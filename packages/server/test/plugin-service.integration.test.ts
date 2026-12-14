import { eq, inArray, sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containerRemovals, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Plugin services end to end: a plugin backend holding a scoped service token calling `/api/containers/*`, which is
 * the whole point of the service token existing. Everything here goes over the real HTTP surface with a
 * real issued token rather than through `AclService` directly — the seam being proved is precisely that
 * the routes accept the credential and hand it to the one guard.
 *
 * Two fixture plugins are served from one origin so the "a service may only create the types it
 * declares" rule has something to be refused with: `stest-widget` is creatable anywhere, and belongs to
 * somebody else.
 */
const prefix = `svctest-${Date.now()}`;
const password = "test-password-not-secret";
const mailPluginId = "dev.note.stest-mail";
const widgetPluginId = "dev.note.stest-widget";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl: string;

/** The plugin service's own credential. Issued once in `beforeAll`, used by every service call below. */
let serviceToken = "";
/** The member's private root — a `directory`, so a type the mail service must never reach. */
let rootId = "";
/** A container of the service's own type, owned by the member. The service's way into the tree. */
let accountId = "";

const admin = { id: uuidv7(), email: `${prefix}-admin@example.test`, token: "" };
const member = { id: uuidv7(), email: `${prefix}-member@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const mailManifest = {
    id: mailPluginId,
    version: "1.0.0",
    name: "Service test mail",
    icon: "mail",
    backend: { baseUrl: "http://127.0.0.1:1/service", events: ["container.changed"] },
    containerTypes: [
        { type: "stest-account", name: "Account", icon: "inbox", creatableIn: ["directory"] },
        {
            type: "stest-message",
            name: "Message",
            icon: "mail",
            creatableIn: ["stest-account"],
            contains: ["stest-note"]
        }
    ]
};

const widgetManifest = {
    id: widgetPluginId,
    version: "1.0.0",
    name: "Service test widget",
    icon: "box",
    // Creatable anywhere, and declared by a *different* plugin: the mail service may see one sitting in
    // its own account container and still not be allowed to touch or create it.
    containerTypes: [
        { type: "stest-widget", name: "Widget", icon: "box", creatableIn: ["*"] },
        // The other arrangement (ADR 0010): this one names `stest-message` explicitly, and the mail
        // fixture's message names it back. That pair — and only that pair — the mail service may
        // create and read, the way the real mail plugin handles an attachment.
        { type: "stest-note", name: "Note", icon: "file", creatableIn: ["stest-message"] }
    ]
};

async function createUser(user: { id: string; email: string }, role: "admin" | "member"): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role,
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

async function installPlugin(path: string): Promise<void> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/plugins",
        headers: auth(admin.token),
        payload: { url: `${originUrl}${path}` }
    });
    expect(response.statusCode).toBe(201);
}

/** Creates a container as a user, over the same route the service uses. */
async function createAsUser(
    token: string,
    body: { type: string; parentId: string | null; title?: string }
): Promise<Record<string, any>> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/containers",
        headers: auth(token),
        payload: body
    });
    expect(response.statusCode).toBe(201);
    return response.json();
}

/** Creates a container as the plugin service. Returns the raw response so failures can be asserted. */
function createAsService(body: { type: string; parentId: string | null; title?: string }) {
    return app.server.inject({
        method: "POST",
        url: "/api/containers",
        headers: auth(serviceToken),
        payload: body
    });
}

beforeAll(async () => {
    origin = createServer((request, response) => {
        const path = (request.url ?? "/").split("?")[0]!;
        const manifest =
            path === "/mail/plugin.json" ? mailManifest : path === "/widget/plugin.json" ? widgetManifest : undefined;
        if (!manifest) {
            response.writeHead(404, { "content-type": "text/plain" });
            return response.end("not found");
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(manifest));
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: ""
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    await createUser(admin, "admin");
    await createUser(member, "member");
    await createUser(stranger, "member");
    admin.token = await login(admin);
    member.token = await login(member);
    stranger.token = await login(stranger);

    await installPlugin("/mail");
    await installPlugin("/widget");

    const issued = await app.server.inject({
        method: "POST",
        url: `/api/plugins/${mailPluginId}/token`,
        headers: auth(admin.token)
    });
    expect(issued.statusCode).toBe(201);
    serviceToken = issued.json().token as string;

    const roots = await app.server.inject({ method: "GET", url: "/api/containers/roots", headers: auth(member.token) });
    expect(roots.statusCode).toBe(200);
    rootId = roots.json()[0].id as string;

    // The user configures the account; from here on the plugin's service maintains what is inside it.
    accountId = (await createAsUser(member.token, { type: "stest-account", parentId: rootId, title: "Account" }))
        .id as string;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id in (${mailPluginId}, ${widgetPluginId})`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
});

describe("a service reading through the container routes", () => {
    it("reads a container whose type its manifest declares", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}`,
            headers: auth(serviceToken)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().id).toBe(accountId);
        // Read and write are one grade for a service; there is no "view" for it to be given.
        expect(response.json().permission).toBe("edit");
    });

    it("404s a container of a type it does not declare, never 403", async () => {
        const directory = await app.server.inject({
            method: "GET",
            url: `/api/containers/${rootId}`,
            headers: auth(serviceToken)
        });
        expect(directory.statusCode).toBe(404);
        expect(directory.json().error.code).toBe("not_found");

        // Another plugin's type, sitting inside this service's own container: still invisible.
        const widget = await createAsUser(member.token, {
            type: "stest-widget",
            parentId: accountId,
            title: "Someone else's"
        });
        const foreign = await app.server.inject({
            method: "GET",
            url: `/api/containers/${widget.id}`,
            headers: auth(serviceToken)
        });
        expect(foreign.statusCode).toBe(404);
        expect(foreign.json().error.code).toBe("not_found");
    });

    it("lists only the children whose types it declares, where the user sees all of them", async () => {
        const parent = (await createAsUser(member.token, { type: "stest-account", parentId: rootId, title: "Listing" }))
            .id as string;
        const message = await createAsService({ type: "stest-message", parentId: parent, title: "Mine" });
        expect(message.statusCode).toBe(201);
        const widget = await createAsUser(member.token, { type: "stest-widget", parentId: parent, title: "Not mine" });

        const asService = await app.server.inject({
            method: "GET",
            url: `/api/containers/${parent}/children`,
            headers: auth(serviceToken)
        });
        expect(asService.statusCode).toBe(200);
        expect(asService.json().items.map((item: { id: string }) => item.id)).toEqual([message.json().id]);

        const asUser = await app.server.inject({
            method: "GET",
            url: `/api/containers/${parent}/children`,
            headers: auth(member.token)
        });
        expect(asUser.json().items.map((item: { id: string }) => item.id)).toEqual([message.json().id, widget.id]);
    });

    it("cannot list the children of a container it cannot see", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${rootId}/children`,
            headers: auth(serviceToken)
        });
        expect(response.statusCode).toBe(404);
    });
});

describe("a service creating containers", () => {
    it("gives the new container to the owner of its parent", async () => {
        const response = await createAsService({ type: "stest-message", parentId: accountId, title: "Hello" });
        expect(response.statusCode).toBe(201);
        const created = response.json();
        // The rule: a service is not a person, so what it creates belongs to whoever owns the parent.
        expect(created.ownerId).toBe(member.id);
        expect(created.parentId).toBe(accountId);
        expect(created.pluginId).toBe(mailPluginId);
        expect(created.permission).toBe("edit");

        const [row] = await db
            .select()
            .from(containers)
            .where(sql`${containers.id} = ${created.id}`);
        expect(row!.ownerId).toBe(member.id);

        // And the invariant that rule exists to protect: the owner is admin over what the plugin made.
        const asOwner = await app.server.inject({
            method: "GET",
            url: `/api/containers/${created.id}`,
            headers: auth(member.token)
        });
        expect(asOwner.statusCode).toBe(200);
        expect(asOwner.json().permission).toBe("admin");
    });

    it("refuses to create a root — a root belongs to a person", async () => {
        const response = await createAsService({ type: "stest-account", parentId: null, title: "Mine now" });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toMatch(/must have a parent/);
    });

    it("refuses a parent it cannot see, as a 404", async () => {
        const response = await createAsService({ type: "stest-account", parentId: rootId, title: "Sneaky" });
        expect(response.statusCode).toBe(404);
    });

    it("creates another plugin's type inside its own, when both manifests name each other", async () => {
        const message = await createAsService({ type: "stest-message", parentId: accountId, title: "With a note" });
        const note = await createAsService({ type: "stest-note", parentId: message.json().id, title: "Attached" });
        expect(note.statusCode).toBe(201);

        // And can read back what it just made — the half that, missing, makes a mirror create the
        // same attachment on every pass because it cannot see the one it stored last time.
        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${note.json().id}`,
            headers: auth(serviceToken)
        });
        expect(read.statusCode).toBe(200);

        const listed = await app.server.inject({
            method: "GET",
            url: `/api/containers/${message.json().id}/children`,
            headers: auth(serviceToken)
        });
        expect(listed.json().items.map((item: { id: string }) => item.id)).toEqual([note.json().id]);
    });

    it("refuses a container type its manifest does not declare", async () => {
        // `stest-widget` is creatableIn "*", so only the service rule stands between it and this call.
        const response = await createAsService({ type: "stest-widget", parentId: accountId, title: "Not mine" });
        expect(response.statusCode).toBe(403);
        expect(response.json().error.code).toBe("forbidden");
    });
});

describe("a service writing containers", () => {
    async function message(title: string): Promise<string> {
        const response = await createAsService({ type: "stest-message", parentId: accountId, title });
        expect(response.statusCode).toBe(201);
        return response.json().id as string;
    }

    it("updates, deletes and restores a container of its own type", async () => {
        const id = await message("Draft");

        const updated = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${id}`,
            headers: auth(serviceToken),
            payload: { title: "Delivered" }
        });
        expect(updated.statusCode).toBe(200);
        expect(updated.json().title).toBe("Delivered");

        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${id}`,
            headers: auth(serviceToken)
        });
        expect(removed.statusCode).toBe(204);
        const trashed = await app.server.inject({
            method: "GET",
            url: `/api/containers/${id}`,
            headers: auth(serviceToken)
        });
        expect(trashed.json().deletedAt).not.toBeNull();

        const restored = await app.server.inject({
            method: "POST",
            url: `/api/containers/${id}/restore`,
            headers: auth(serviceToken)
        });
        expect(restored.statusCode).toBe(200);
        expect(restored.json().deletedAt).toBeNull();
    });

    it("moves a container between parents of its own types", async () => {
        const id = await message("Filed");
        const other = (await createAsUser(member.token, { type: "stest-account", parentId: rootId, title: "Archive" }))
            .id as string;

        const moved = await app.server.inject({
            method: "POST",
            url: `/api/containers/${id}/move`,
            headers: auth(serviceToken),
            payload: { parentId: other }
        });
        expect(moved.statusCode).toBe(200);
        expect(moved.json().parentId).toBe(other);

        // Into a directory it cannot see: 404, and the container stays where it is.
        const refused = await app.server.inject({
            method: "POST",
            url: `/api/containers/${id}/move`,
            headers: auth(serviceToken),
            payload: { parentId: rootId }
        });
        expect(refused.statusCode).toBe(404);
    });

    it("cannot update, delete or restore a container of a foreign type", async () => {
        for (const request of [
            { method: "PATCH" as const, url: `/api/containers/${rootId}`, payload: { title: "Mine now" } },
            { method: "DELETE" as const, url: `/api/containers/${rootId}` },
            { method: "POST" as const, url: `/api/containers/${rootId}/restore` }
        ]) {
            const response = await app.server.inject({ ...request, headers: auth(serviceToken) });
            expect(response.statusCode).toBe(404);
        }
    });
});

describe("what a service is still not", () => {
    it("is not a user: the routes that need one refuse its token outright", async () => {
        for (const url of ["/api/containers/roots", `/api/containers/${accountId}/acl`, "/api/container-types"]) {
            const response = await app.server.inject({ method: "GET", url, headers: auth(serviceToken) });
            expect(response.statusCode).toBe(401);
        }
        const write = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/acl`,
            headers: auth(serviceToken),
            payload: { grants: [] }
        });
        expect(write.statusCode).toBe(401);
    });

    it("has no admin role", async () => {
        const listed = await app.server.inject({ method: "GET", url: "/api/plugins", headers: auth(serviceToken) });
        expect(listed.statusCode).toBe(401);
        const issued = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${widgetPluginId}/token`,
            headers: auth(serviceToken)
        });
        expect(issued.statusCode).toBe(401);
    });

    it("stops working the moment its plugin is disabled", async () => {
        const disable = async (enabled: boolean) =>
            app.server.inject({
                method: "PATCH",
                url: `/api/plugins/${mailPluginId}`,
                headers: auth(admin.token),
                payload: { enabled }
            });

        await disable(false);
        try {
            const response = await app.server.inject({
                method: "GET",
                url: `/api/containers/${accountId}`,
                headers: auth(serviceToken)
            });
            expect(response.statusCode).toBe(401);
        } finally {
            await disable(true);
        }
    });

    it("refuses a service token that is not one of ours, and an absent one", async () => {
        for (const headers of [auth("note_svc_definitely-not-real"), auth("garbage"), undefined]) {
            const response = await app.server.inject({
                method: "GET",
                url: `/api/containers/${accountId}`,
                ...(headers && { headers })
            });
            expect(response.statusCode).toBe(401);
        }
    });
});

describe("the user path through the same routes", () => {
    it("is unaffected: a user still owns, reads and writes what they create", async () => {
        const created = await createAsUser(member.token, {
            type: "stest-message",
            parentId: accountId,
            title: "By hand"
        });
        expect(created.ownerId).toBe(member.id);
        expect(created.permission).toBe("admin");

        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${created.id}`,
            headers: auth(member.token)
        });
        expect(read.statusCode).toBe(200);
        expect(read.json().permission).toBe("admin");

        const renamed = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${created.id}`,
            headers: auth(member.token),
            payload: { title: "Renamed" }
        });
        expect(renamed.json().title).toBe("Renamed");

        // A directory is still perfectly readable by the user the service was refused on.
        const root = await app.server.inject({
            method: "GET",
            url: `/api/containers/${rootId}`,
            headers: auth(member.token)
        });
        expect(root.statusCode).toBe(200);
        expect(root.json().permission).toBe("admin");
    });

    it("is unaffected: someone else's container is still 404, and no credential is still 401", async () => {
        const asStranger = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}`,
            headers: auth(stranger.token)
        });
        expect(asStranger.statusCode).toBe(404);

        const anonymous = await app.server.inject({ method: "GET", url: `/api/containers/${accountId}` });
        expect(anonymous.statusCode).toBe(401);
    });
});

/**
 * ADR 0069. A mirror that is about to write a room's messages again has to get the old ones out of
 * the way, and a soft delete is the wrong instrument: it would leave a second copy of the room in
 * somebody's trash for a week. What is being proved here is that the rows are *gone* — not trashed,
 * not orphaned — and that the capability stops at the calling plugin's own types.
 */
describe("a service discarding the children it is about to import again", () => {
    /**
     * An account of this block's own, because a discard is defined over *everything* under a parent
     * and the shared fixture has been collecting messages since the first test in this file. Counting
     * what a sweep swept means owning what it sweeps.
     */
    let ownAccountId = "";

    beforeAll(async () => {
        const account = await createAsUser(member.token, {
            type: "stest-account",
            parentId: rootId,
            title: "Discard fixture"
        });
        ownAccountId = account.id as string;
    });

    /** A message of the service's own type, with a note of the paired type underneath it. */
    async function seedMessage(title: string): Promise<{ messageId: string; noteId: string }> {
        const message = await createAsService({ type: "stest-message", parentId: ownAccountId, title });
        expect(message.statusCode).toBe(201);
        const messageId = message.json().id as string;
        const note = await createAsService({ type: "stest-note", parentId: messageId, title: `${title} note` });
        expect(note.statusCode).toBe(201);
        return { messageId, noteId: note.json().id as string };
    }

    function discard(parentId: string, types: string[], token = serviceToken) {
        return app.server.inject({
            method: "POST",
            url: `/api/containers/${parentId}/discard`,
            headers: auth(token),
            payload: { types }
        });
    }

    async function rowCount(id: string): Promise<number> {
        const rows = await db.select({ id: containers.id }).from(containers).where(eq(containers.id, id));
        return rows.length;
    }

    it("destroys the matching children with their subtrees, leaving nothing in the trash", async () => {
        const first = await seedMessage("First");
        const second = await seedMessage("Second");

        const response = await discard(ownAccountId, ["stest-message"]);
        expect(response.statusCode).toBe(200);
        // Two messages and the note under each: the subtree goes whole, which is the difference
        // between this and a purge (a purge stops at anything still alive underneath).
        expect(response.json().discarded).toBe(4);

        for (const id of [first.messageId, first.noteId, second.messageId, second.noteId]) {
            expect(await rowCount(id)).toBe(0);
        }

        // ADR 0103: the only place a row is destroyed is also the place that records it going, or a
        // copy that has read the log would never learn these ids are gone.
        const tombstones = await db
            .select({ containerId: containerRemovals.containerId })
            .from(containerRemovals)
            .where(inArray(containerRemovals.containerId, [first.messageId, first.noteId]));
        expect(tombstones).toHaveLength(2);
    });

    it("takes a child the mirror had already soft-deleted", async () => {
        const { messageId } = await seedMessage("Withdrawn upstream");
        const deleted = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${messageId}`,
            headers: auth(serviceToken)
        });
        expect(deleted.statusCode).toBe(204);

        // In the trash, so still a row, and still this mirror's to drop.
        expect(await rowCount(messageId)).toBe(1);
        const response = await discard(ownAccountId, ["stest-message"]);
        expect(response.statusCode).toBe(200);
        expect(await rowCount(messageId)).toBe(0);
    });

    it("refuses a type the calling plugin did not declare, and leaves it alone", async () => {
        const widget = await createAsUser(member.token, {
            type: "stest-widget",
            parentId: ownAccountId,
            title: "Somebody else's"
        });

        const response = await discard(ownAccountId, ["stest-widget"]);
        expect(response.statusCode).toBe(403);
        expect(await rowCount(widget.id)).toBe(1);

        // Named beside a type it may have, the whole request is refused rather than half-applied.
        const { messageId } = await seedMessage("Beside it");
        const mixed = await discard(ownAccountId, ["stest-message", "stest-widget"]);
        expect(mixed.statusCode).toBe(403);
        expect(await rowCount(messageId)).toBe(1);
        expect(await rowCount(widget.id)).toBe(1);
    });

    it("is refused to a person, however much of the tree is theirs", async () => {
        const { messageId } = await seedMessage("Mine");
        const response = await discard(ownAccountId, ["stest-message"], member.token);
        // `service` only: a person wanting a room's history gone deletes the room.
        expect(response.statusCode).toBe(401);
        expect(await rowCount(messageId)).toBe(1);
    });
});

/**
 * A service's socket catches up after a reconnect (2026-12-14): the platform names the feed's
 * position in `serviceWelcome`, and a new socket's `serviceCatchUp` from an older one is answered with
 * the `containerChanged` frames the service would have been pushed meanwhile — its own types, and the
 * child types both manifests name, never another plugin's.
 */
describe("a service catching up over its socket", () => {
    type Frame = { type: string; [key: string]: any };

    /** A service socket, welcomed; `next` waits for the first frame of a type. */
    async function serviceSocket(): Promise<{
        welcome: Frame;
        send: (frame: unknown) => void;
        next: (type: string) => Promise<Frame>;
        close: () => void;
    }> {
        const address = app.server.server.address() as AddressInfo;
        const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);
        const frames: Frame[] = [];
        const waiters: (() => void)[] = [];
        socket.addEventListener("message", (event: MessageEvent) => {
            frames.push(JSON.parse(String(event.data)) as Frame);
            waiters.splice(0).forEach((wake) => wake());
        });
        const next = async (type: string): Promise<Frame> => {
            for (let round = 0; round < 50; round += 1) {
                const found = frames.find((frame) => frame.type === type);
                if (found) {
                    return found;
                }
                await new Promise<void>((resolve) => {
                    waiters.push(resolve);
                    setTimeout(resolve, 200);
                });
            }
            throw new Error(`no ${type} frame`);
        };
        await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
        const send = (frame: unknown): void => socket.send(JSON.stringify(frame));
        send({ channel: "system", type: "serviceHello", serviceToken, clientId: `svc-${uuidv7()}` });
        return { welcome: await next("serviceWelcome"), send, next, close: () => socket.close() };
    }

    beforeAll(async () => {
        await app.server.listen({ port: 0, host: "127.0.0.1" });
    });

    it("names the feed's position, and answers a catch-up with what changed past one", async () => {
        const [{ before }] = (await db.execute(sql`select coalesce(max(rev), 0)::int as before from container`)) as {
            before: number;
        }[];

        const made = await createAsService({ type: "stest-message", parentId: accountId, title: "Missed" });
        expect(made.statusCode).toBe(201);
        const messageId = made.json().id as string;
        const note = await createAsService({ type: "stest-note", parentId: messageId, title: "Attached" });
        expect(note.statusCode).toBe(201);
        const widget = await createAsUser(member.token, {
            type: "stest-widget",
            parentId: accountId,
            title: "Foreign"
        });
        const trashed = await createAsService({ type: "stest-message", parentId: accountId, title: "Gone" });
        const trashedId = trashed.json().id as string;
        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/containers/${trashedId}`,
            headers: auth(serviceToken)
        });
        expect(removed.statusCode).toBe(204);

        const service = await serviceSocket();
        expect(typeof service.welcome.position).toBe("number");
        service.send({ channel: "system", type: "serviceCatchUp", since: before, ageMs: 0 });
        const answer = await service.next("serviceChanges");
        const changes = new Map(
            (answer.changes as { containerId: string; change: string }[]).map((c) => [c.containerId, c.change])
        );
        expect(changes.get(messageId)).toBe("created");
        expect(changes.get(note.json().id as string)).toBe("created");
        expect(changes.get(trashedId)).toBe("deleted");
        expect(changes.has(widget.id as string)).toBe(false);
        expect(answer.truncated).toBe(false);

        // Once per socket.
        service.send({ channel: "system", type: "serviceCatchUp", since: before, ageMs: 0 });
        expect((await service.next("error")).code).toBe("forbidden");
        service.close();
    });

    it("says updated for a row made before the window the service may have missed", async () => {
        const made = await createAsService({ type: "stest-message", parentId: accountId, title: "Old" });
        const id = made.json().id as string;
        await db.execute(sql`update container set created_at = now() - interval '1 day' where id = ${id}`);
        const [{ before }] = (await db.execute(sql`select coalesce(max(rev), 0)::int as before from container`)) as {
            before: number;
        }[];
        const renamed = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${id}`,
            headers: auth(serviceToken),
            payload: { title: "Renamed" }
        });
        expect(renamed.statusCode).toBe(200);

        const service = await serviceSocket();
        service.send({ channel: "system", type: "serviceCatchUp", since: before, ageMs: 1_000 });
        const answer = await service.next("serviceChanges");
        expect(answer.changes).toContainEqual({ containerId: id, parentId: accountId, change: "updated" });
        service.close();
    });
});

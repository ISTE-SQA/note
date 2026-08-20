import { emptyLayout, type Layout } from "@note/protocol";
import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The shell's server half (Milestone 5): view groups with their pane layouts (Note.md §6.1, §6.3) and
 * notifications (§9).
 *
 * Two things are worth proving here and neither is CRUD. A **layout** arrives as `jsonb` from a
 * browser, so the tree invariants have to be checked before it is stored rather than survived on the
 * way out. And **emitting a notification** is the one place in the platform where one principal
 * addresses another person directly, so who may do that — and about what — is the whole test.
 */
const prefix = `shell-${Date.now()}`;
const password = "test-password-not-secret";
const mailPluginId = "dev.note.shelltest-mail";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl = "";
let serviceToken = "";

const admin = { id: uuidv7(), email: `${prefix}-admin@example.test`, token: "" };
const member = { id: uuidv7(), email: `${prefix}-member@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

/** The member's private root, and a container of the plugin's own type inside it. */
let rootId = "";
let accountId = "";

const manifest = {
    id: mailPluginId,
    version: "1.0.0",
    name: "Shell test mail",
    icon: "mail",
    backend: { baseUrl: "http://127.0.0.1:1/service", events: ["container.changed"] },
    containerTypes: [{ type: "shelltest-account", name: "Account", icon: "inbox", creatableIn: ["directory"] }]
};

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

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

function emit(token: string, payload: Record<string, unknown>) {
    return app.server.inject({ method: "POST", url: "/api/notifications", headers: auth(token), payload });
}

async function inbox(token: string) {
    const response = await app.server.inject({ method: "GET", url: "/api/notifications", headers: auth(token) });
    expect(response.statusCode).toBe(200);
    return response.json() as {
        items: { id: string; title: string; count: number; source: string }[];
        unreadCount: number;
    };
}

/** A two-pane layout: one split holding two leaves, which is the shape everything below mutates. */
function splitLayout(containerId: string): Layout {
    return {
        nodes: [
            { id: "root", parentId: null, direction: "row", size: 1, tabs: [], activeTabId: null },
            {
                id: "left",
                parentId: "root",
                direction: null,
                size: 1,
                tabs: [{ id: "tab-1", containerId, kind: "start", preview: false }],
                activeTabId: "tab-1"
            },
            { id: "right", parentId: "root", direction: null, size: 1, tabs: [], activeTabId: null }
        ],
        activeNodeId: "left"
    };
}

beforeAll(async () => {
    origin = createServer((request, response) => {
        if ((request.url ?? "/").split("?")[0] !== "/mail/plugin.json") {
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
        // Nothing listens there, so the queue and the bus both fall back in-process — see the comment
        // in `export.integration.test.ts`: a suite that used the dev Redis leaves work behind in it.
        REDIS_URL: "redis://127.0.0.1:6399",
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

    const installed = await app.server.inject({
        method: "POST",
        url: "/api/plugins",
        headers: auth(admin.token),
        payload: { url: `${originUrl}/mail` }
    });
    expect(installed.statusCode).toBe(201);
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

    const account = await app.server.inject({
        method: "POST",
        url: "/api/containers",
        headers: auth(member.token),
        payload: { type: "shelltest-account", parentId: rootId, title: "Account" }
    });
    expect(account.statusCode).toBe(201);
    accountId = account.json().id as string;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from notification where user_id in ${ids}`);
        await db.execute(sql`delete from notification_mute where user_id in ${ids}`);
        await db.execute(sql`delete from view_group where user_id in ${ids}`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id = ${mailPluginId}`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
});

describe("view groups", () => {
    let groupId = "";

    it("starts empty and creates one with a single empty pane", async () => {
        const before = await app.server.inject({ method: "GET", url: "/api/view-groups", headers: auth(member.token) });
        expect(before.statusCode).toBe(200);
        expect(before.json()).toEqual([]);

        const created = await app.server.inject({
            method: "POST",
            url: "/api/view-groups",
            headers: auth(member.token),
            payload: { name: "Work" }
        });
        expect(created.statusCode).toBe(201);
        const group = created.json();
        groupId = group.id as string;
        expect(group.name).toBe("Work");
        expect(group.open).toBe(true);
        expect(group.pinned).toBe(false);
        expect(group.layout.nodes).toHaveLength(1);
    });

    it("stores a layout and hands it back unchanged", async () => {
        const layout = splitLayout(accountId);
        const patched = await app.server.inject({
            method: "PATCH",
            url: `/api/view-groups/${groupId}`,
            headers: auth(member.token),
            payload: { layout, pinned: true }
        });
        expect(patched.statusCode).toBe(200);
        expect(patched.json().layout).toEqual(layout);
        expect(patched.json().pinned).toBe(true);

        const listed = await app.server.inject({ method: "GET", url: "/api/view-groups", headers: auth(member.token) });
        expect(listed.json()[0].layout.nodes).toHaveLength(3);
    });

    /**
     * The reason `validateLayout` is shared with the client rather than being a client-side nicety.
     * A flat node list can express a cycle, and a cycle would be a hang on the next load — for the
     * user who saved it, forever, since it is their own stored state that does it.
     */
    it("refuses a layout that is not a tree", async () => {
        const cyclic: Layout = {
            nodes: [
                { id: "a", parentId: "b", direction: "row", size: 1, tabs: [], activeTabId: null },
                { id: "b", parentId: "a", direction: "row", size: 1, tabs: [], activeTabId: null }
            ],
            activeNodeId: "a"
        };
        const response = await app.server.inject({
            method: "PATCH",
            url: `/api/view-groups/${groupId}`,
            headers: auth(member.token),
            payload: { layout: cyclic }
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toMatch(/root/i);
    });

    it("refuses a pane that both splits and holds tabs", async () => {
        const confused: Layout = {
            nodes: [
                {
                    id: "root",
                    parentId: null,
                    direction: "row",
                    size: 1,
                    tabs: [{ id: "t", containerId: accountId, preview: false }],
                    activeTabId: "t"
                }
            ],
            activeNodeId: "root"
        };
        const response = await app.server.inject({
            method: "PATCH",
            url: `/api/view-groups/${groupId}`,
            headers: auth(member.token),
            payload: { layout: confused }
        });
        expect(response.statusCode).toBe(400);
    });

    it("keeps one user's groups out of another's", async () => {
        const listed = await app.server.inject({
            method: "GET",
            url: "/api/view-groups",
            headers: auth(stranger.token)
        });
        expect(listed.json()).toEqual([]);

        // "No such group", not "not yours": the second answer confirms that an id somebody guessed
        // exists. The route reads before it writes, so nothing is modified either way.
        const patched = await app.server.inject({
            method: "PATCH",
            url: `/api/view-groups/${groupId}`,
            headers: auth(stranger.token),
            payload: { name: "Mine now" }
        });
        expect(patched.statusCode).toBe(404);

        const deleted = await app.server.inject({
            method: "DELETE",
            url: `/api/view-groups/${groupId}`,
            headers: auth(stranger.token)
        });
        expect(deleted.statusCode).toBe(404);
    });

    it("orders the rail by sort key and reorders on request", async () => {
        const second = await app.server.inject({
            method: "POST",
            url: "/api/view-groups",
            headers: auth(member.token),
            payload: { name: "Second" }
        });
        const secondId = second.json().id as string;

        const before = await app.server.inject({ method: "GET", url: "/api/view-groups", headers: auth(member.token) });
        expect(before.json().map((group: { name: string }) => group.name)).toEqual(["Work", "Second"]);

        const moved = await app.server.inject({
            method: "POST",
            url: `/api/view-groups/${secondId}/reorder`,
            headers: auth(member.token),
            payload: { afterId: null }
        });
        expect(moved.statusCode).toBe(200);

        const after = await app.server.inject({ method: "GET", url: "/api/view-groups", headers: auth(member.token) });
        expect(after.json().map((group: { name: string }) => group.name)).toEqual(["Second", "Work"]);

        await app.server.inject({
            method: "DELETE",
            url: `/api/view-groups/${secondId}`,
            headers: auth(member.token)
        });
    });

    it("deletes one", async () => {
        const deleted = await app.server.inject({
            method: "DELETE",
            url: `/api/view-groups/${groupId}`,
            headers: auth(member.token)
        });
        expect(deleted.statusCode).toBe(204);
        const listed = await app.server.inject({ method: "GET", url: "/api/view-groups", headers: auth(member.token) });
        expect(listed.json()).toEqual([]);
    });

    it("accepts the empty layout the client starts from", async () => {
        const created = await app.server.inject({
            method: "POST",
            url: "/api/view-groups",
            headers: auth(member.token),
            payload: { layout: emptyLayout("pane-a") }
        });
        expect(created.statusCode).toBe(201);
        expect(created.json().layout.activeNodeId).toBe("pane-a");
        await app.server.inject({
            method: "DELETE",
            url: `/api/view-groups/${created.json().id}`,
            headers: auth(member.token)
        });
    });
});

describe("who may notify whom", () => {
    it("lets a user notify itself, and nobody else", async () => {
        const own = await emit(member.token, { kind: "test.self", title: "A note to self" });
        expect(own.statusCode).toBe(201);
        expect(own.json().source).toBe("shell");

        const other = await emit(member.token, {
            userId: stranger.id,
            kind: "test.spam",
            title: "Buy my product"
        });
        expect(other.statusCode).toBe(403);
        expect((await inbox(stranger.token)).items).toHaveLength(0);
    });

    it("checks the user's own permission on the container they name", async () => {
        const response = await emit(stranger.token, {
            containerId: accountId,
            kind: "test.peek",
            title: "About a container I cannot read"
        });
        // A stranger cannot even confirm the container exists, which is why this is a 404 rather than
        // a 403 — the ACL guard's answer, unmodified.
        expect(response.statusCode).toBe(404);
    });

    it("lets a plugin service notify a user about a container of its own type", async () => {
        const response = await emit(serviceToken, {
            userId: member.id,
            containerId: accountId,
            kind: "mail.received",
            title: "3 new messages",
            body: "In Account",
            actions: [{ id: "open", label: "Open", kind: "open" }]
        });
        expect(response.statusCode).toBe(201);
        expect(response.json().source).toBe(mailPluginId);

        const listed = await inbox(member.token);
        expect(listed.items[0]?.title).toBe("3 new messages");
        expect(listed.unreadCount).toBe(2);
    });

    it("refuses a service that names a recipient who cannot read the container", async () => {
        const response = await emit(serviceToken, {
            userId: stranger.id,
            containerId: accountId,
            kind: "mail.received",
            title: "Something about somebody else's mailbox"
        });
        expect(response.statusCode).toBe(403);
        expect((await inbox(stranger.token)).items).toHaveLength(0);
    });

    it("refuses a service that names a container it does not own the type of", async () => {
        // `rootId` is a `directory` — the member can read it, so only the plugin's own authority
        // stands between this call and a notification about somebody's whole tree.
        const response = await emit(serviceToken, {
            userId: member.id,
            containerId: rootId,
            kind: "mail.received",
            title: "About a directory"
        });
        expect(response.statusCode).toBe(403);
    });

    it("refuses a service that names no container at all", async () => {
        const response = await emit(serviceToken, { userId: member.id, kind: "mail.hello", title: "Hello" });
        expect(response.statusCode).toBe(400);
    });
});

describe("the notification centre", () => {
    it("coalesces repeated emissions with the same dedup key", async () => {
        const first = await emit(serviceToken, {
            userId: member.id,
            containerId: accountId,
            kind: "mail.sync",
            title: "1 new message",
            dedupeKey: `${accountId}:unread`
        });
        expect(first.statusCode).toBe(201);
        expect(first.json().count).toBe(1);

        const second = await emit(serviceToken, {
            userId: member.id,
            containerId: accountId,
            kind: "mail.sync",
            title: "2 new messages",
            dedupeKey: `${accountId}:unread`
        });
        expect(second.statusCode).toBe(201);
        expect(second.json().id).toBe(first.json().id);
        expect(second.json().count).toBe(2);
        // The text is the *latest* one: a stale count in a notification is worse than no notification.
        expect(second.json().title).toBe("2 new messages");
    });

    it("marks everything read, and a re-raised notification is unread again", async () => {
        const read = await app.server.inject({
            method: "POST",
            url: "/api/notifications/read",
            headers: auth(member.token),
            payload: { all: true }
        });
        expect(read.statusCode).toBe(200);
        expect(read.json().unreadCount).toBe(0);
        expect((await inbox(member.token)).unreadCount).toBe(0);

        await emit(serviceToken, {
            userId: member.id,
            containerId: accountId,
            kind: "mail.sync",
            title: "3 new messages",
            dedupeKey: `${accountId}:unread`
        });
        expect((await inbox(member.token)).unreadCount).toBe(1);
    });

    it("mutes a source, drops what it emits, and says so with a 204", async () => {
        const muted = await app.server.inject({
            method: "PUT",
            url: "/api/notifications/mutes",
            headers: auth(member.token),
            payload: { mutes: [{ source: mailPluginId, kind: "*" }] }
        });
        expect(muted.statusCode).toBe(200);
        expect(muted.json()).toEqual([{ source: mailPluginId, kind: "*" }]);

        const before = (await inbox(member.token)).items.length;
        const dropped = await emit(serviceToken, {
            userId: member.id,
            containerId: accountId,
            kind: "mail.received",
            title: "Muted"
        });
        // Accepted, and silently not stored: what somebody has chosen not to hear is not the
        // emitter's business, so it is not told the difference.
        expect(dropped.statusCode).toBe(204);
        expect((await inbox(member.token)).items).toHaveLength(before);

        await app.server.inject({
            method: "PUT",
            url: "/api/notifications/mutes",
            headers: auth(member.token),
            payload: { mutes: [] }
        });
    });

    it("dismisses one and keeps the badge in step", async () => {
        await emit(member.token, { kind: "test.dismiss", title: "Dismiss me" });
        const listed = await inbox(member.token);
        const target = listed.items.find((item) => item.title === "Dismiss me");
        expect(target).toBeDefined();

        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/notifications/${target!.id}`,
            headers: auth(member.token)
        });
        expect(removed.statusCode).toBe(200);
        expect(removed.json().unreadCount).toBe(listed.unreadCount - 1);

        const again = await app.server.inject({
            method: "DELETE",
            url: `/api/notifications/${target!.id}`,
            headers: auth(member.token)
        });
        expect(again.statusCode).toBe(404);
    });

    it("pages newest first", async () => {
        for (const title of ["page-1", "page-2", "page-3"]) {
            const response = await emit(member.token, { kind: "test.page", title });
            expect(response.statusCode).toBe(201);
        }
        const first = await app.server.inject({
            method: "GET",
            url: "/api/notifications?limit=2",
            headers: auth(member.token)
        });
        expect(first.statusCode).toBe(200);
        expect(first.json().items).toHaveLength(2);
        expect(first.json().items[0].title).toBe("page-3");
        expect(first.json().nextCursor).not.toBeNull();

        const second = await app.server.inject({
            method: "GET",
            url: `/api/notifications?limit=2&before=${encodeURIComponent(first.json().nextCursor)}`,
            headers: auth(member.token)
        });
        expect(second.json().items[0].title).toBe("page-1");
    });

    it("deletes a notification with the container it is about", async () => {
        const container = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(member.token),
            payload: { type: "shelltest-account", parentId: rootId, title: "Temporary" }
        });
        const temporaryId = container.json().id as string;
        await emit(serviceToken, {
            userId: member.id,
            containerId: temporaryId,
            kind: "mail.received",
            title: "About something temporary"
        });

        // Hard delete, which is what the foreign key is for. A soft delete leaves the row, and should:
        // the container is in the trash and can come back out of it.
        await db.execute(sql`delete from container where id = ${temporaryId}`);
        const listed = await inbox(member.token);
        expect(listed.items.some((item) => item.title === "About something temporary")).toBe(false);
    });

    /** Last in the file on purpose: it empties the member's centre, which everything above builds up. */
    it("clears the whole centre, and only the caller's", async () => {
        // A user token may notify itself, which is the cheapest way to give the stranger a row to
        // keep. The predicate is the person, not the table.
        expect((await emit(stranger.token, { kind: "test.self", title: "The stranger's own" })).statusCode).toBe(201);
        expect((await inbox(member.token)).items.length).toBeGreaterThan(0);

        const cleared = await app.server.inject({
            method: "DELETE",
            url: "/api/notifications",
            headers: auth(member.token)
        });
        expect(cleared.statusCode).toBe(200);
        expect(cleared.json().unreadCount).toBe(0);

        const after = await inbox(member.token);
        expect(after.items).toEqual([]);
        expect(after.unreadCount).toBe(0);
        expect((await inbox(stranger.token)).items).toHaveLength(1);
    });
});

import { emptyLayout, type Layout } from "@note/protocol";
import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import type { NotificationEmission } from "../src/shell/notifications.js";

/**
 * The shell's server half (Milestone 5): view groups with their pane layouts and
 * notifications.
 *
 * Two things are worth proving here and neither is CRUD. A **layout** arrives as `jsonb` from a
 * browser, so the tree invariants have to be checked before it is stored rather than survived on the
 * way out. And a **notification** is sent as the workflow it came from (ADR 0053), so a mute is per
 * workflow — and nothing on the wire can send one at all.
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

/** Two workflows, by id only: a source is a name, and nothing checks that it names a container. */
const workflowA = uuidv7();
const workflowB = uuidv7();

/** What the runner's `notify` step does, without a graph around it. */
function emit(userId: string, fields: Partial<NotificationEmission> & { title: string }) {
    return app.server.notifications.emit({
        userId,
        workflowId: workflowA,
        kind: "workflow.notify",
        containerId: null,
        ...fields
    });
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
     * The saved workspaces are a launch read the desktop copy answers without asking (ADR 0135), so
     * every write has to say so to this person's other windows — and only for a write that happened.
     */
    it("says the listing moved to its owner on every write, and not on a refused one", async () => {
        const said = vi.spyOn(app.server.notify, "readChanged");
        try {
            const reopened = await app.server.inject({
                method: "PATCH",
                url: `/api/view-groups/${groupId}`,
                headers: auth(member.token),
                payload: { open: true }
            });
            expect(reopened.statusCode).toBe(200);
            expect(said.mock.calls).toEqual([[member.id, "viewGroups"]]);

            const refused = await app.server.inject({
                method: "PATCH",
                url: `/api/view-groups/${uuidv7()}`,
                headers: auth(member.token),
                payload: { name: "Nobody's" }
            });
            expect(refused.statusCode).toBe(404);
            expect(said).toHaveBeenCalledTimes(1);
        } finally {
            said.mockRestore();
        }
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
    /**
     * ADR 0053. The route used to take a plugin service token or a user token, and nothing in the
     * product called it — so all it did was attribute every notification to `shell` and leave the
     * per-plugin mute switches matching nothing. For any credential, it is simply not there.
     */
    it("has no emit route, for a user or for a plugin service", async () => {
        const asUser = await app.server.inject({
            method: "POST",
            url: "/api/notifications",
            headers: auth(member.token),
            payload: { kind: "test.self", title: "A note to self" }
        });
        expect(asUser.statusCode).toBe(404);
        expect((await inbox(member.token)).items).toHaveLength(0);
    });

    it("sends as the workflow it came from, about a container the recipient can read", async () => {
        const sent = await emit(member.id, {
            containerId: accountId,
            title: "3 new messages",
            body: "In Account",
            icon: "mail",
            color: "blue"
        });
        expect(sent?.source).toBe(`workflow:${workflowA}`);
        expect(sent?.kind).toBe("workflow.notify");

        const listed = await inbox(member.token);
        expect(listed.items[0]?.title).toBe("3 new messages");
        expect(listed.items[0]?.source).toBe(`workflow:${workflowA}`);
        expect(listed.unreadCount).toBe(1);
    });

    it("refuses a container the recipient cannot read", async () => {
        // The ACL guard's own answer — a stranger cannot even learn the container exists — and nothing
        // is stored: a title about somebody else's mailbox is the leak this check is for.
        await expect(
            emit(stranger.id, { containerId: accountId, title: "Something about somebody else's mailbox" })
        ).rejects.toMatchObject({ code: "not_found" });
        expect((await inbox(stranger.token)).items).toHaveLength(0);
    });
});

describe("the notification centre", () => {
    it("marks everything read, and a new notification is unread again", async () => {
        const read = await app.server.inject({
            method: "POST",
            url: "/api/notifications/read",
            headers: auth(member.token),
            payload: { all: true }
        });
        expect(read.statusCode).toBe(200);
        expect(read.json().unreadCount).toBe(0);
        expect((await inbox(member.token)).unreadCount).toBe(0);

        await emit(member.id, { containerId: accountId, title: "4 new messages" });
        expect((await inbox(member.token)).unreadCount).toBe(1);
    });

    it("mutes one workflow and not another", async () => {
        const told = vi.spyOn(app.server.notify, "mutesChanged");
        const muted = await app.server.inject({
            method: "PUT",
            url: "/api/notifications/mutes",
            headers: auth(member.token),
            payload: { mutes: [{ source: `workflow:${workflowA}`, kind: "*" }] }
        });
        expect(muted.statusCode).toBe(200);
        expect(muted.json()).toEqual([{ source: `workflow:${workflowA}`, kind: "*" }]);
        // The person's other windows and devices are told the set the write left (2026-12-14).
        expect(told).toHaveBeenCalledWith(member.id, [{ source: `workflow:${workflowA}`, kind: "*" }]);
        told.mockRestore();

        const before = (await inbox(member.token)).items.length;
        // Dropped rather than stored-and-hidden, and the emitter is not told it failed: the step did
        // what it was drawn to do, and somebody has said they would rather not hear about it.
        expect(await emit(member.id, { title: "Muted" })).toBeUndefined();
        expect((await inbox(member.token)).items).toHaveLength(before);

        // The one that was the point of making sources per workflow: its neighbour still gets through.
        expect(await emit(member.id, { workflowId: workflowB, title: "Not muted" })).toBeDefined();
        expect((await inbox(member.token)).items).toHaveLength(before + 1);

        await app.server.inject({
            method: "PUT",
            url: "/api/notifications/mutes",
            headers: auth(member.token),
            payload: { mutes: [] }
        });
    });

    /**
     * What the settings dialog lists. It was a filter-only search for a day, and on an instance where
     * other accounts own hundreds of newer workflows that scan gave up before it reached this one's.
     * Answered from the person's own trees, so a stranger's list is untouched by the member's workflow.
     */
    it("lists the workflows a person can read as their sources, and nobody else's", async () => {
        const created = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(member.token),
            payload: { type: "workflow", parentId: rootId, title: `${prefix} tells me things` }
        });
        expect(created.statusCode).toBe(201);
        const workflowId = created.json().id as string;

        const mine = await app.server.inject({
            method: "GET",
            url: "/api/notifications/sources",
            headers: auth(member.token)
        });
        expect(mine.statusCode).toBe(200);
        expect(mine.json()).toContainEqual({ workflowId, title: `${prefix} tells me things` });

        const theirs = await app.server.inject({
            method: "GET",
            url: "/api/notifications/sources",
            headers: auth(stranger.token)
        });
        expect(theirs.statusCode).toBe(200);
        expect(theirs.json().map((source: { workflowId: string }) => source.workflowId)).not.toContain(workflowId);

        // In the trash it is not a source any more.
        await db.execute(sql`update container set deleted_at = now() where id = ${workflowId}`);
        const trashed = await app.server.inject({
            method: "GET",
            url: "/api/notifications/sources",
            headers: auth(member.token)
        });
        expect(trashed.json().map((source: { workflowId: string }) => source.workflowId)).not.toContain(workflowId);
    });

    it("dismisses one and keeps the badge in step", async () => {
        await emit(member.id, { title: "Dismiss me" });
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
            expect(await emit(member.id, { title })).toBeDefined();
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
        await emit(member.id, { containerId: temporaryId, title: "About something temporary" });

        // Hard delete, which is what the foreign key is for. A soft delete leaves the row, and should:
        // the container is in the trash and can come back out of it.
        await db.execute(sql`delete from container where id = ${temporaryId}`);
        const listed = await inbox(member.token);
        expect(listed.items.some((item) => item.title === "About something temporary")).toBe(false);
    });

    /** Last in the file on purpose: it empties the member's centre, which everything above builds up. */
    it("clears the whole centre, and only the caller's", async () => {
        // The stranger gets a row of their own to keep. The predicate is the person, not the table.
        expect(await emit(stranger.id, { title: "The stranger's own" })).toBeDefined();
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

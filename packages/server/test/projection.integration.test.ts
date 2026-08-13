import { eq, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { ContainerService } from "../src/containers/service.js";
import { ContainerTypeRegistry } from "../src/containers/registry.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containerReferences, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * What the server derives from a document's CRDT without a browser (Note.md D2): the title, the
 * `container_reference` mirror and the text projection behind `GET /api/containers/:id/text`.
 *
 * The documents here are inserted directly rather than created through {@link ContainerService},
 * because the `document` type comes from a plugin and installing one would make these tests about the
 * registry instead. The row is all the projection reads.
 */
const prefix = `proj-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let acl: AclService;
let containerService: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const friend = { id: uuidv7(), email: `${prefix}-friend@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };
let rootId = "";
let sortKey = 0;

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

/** A container of an arbitrary type, including types no installed plugin declares. */
async function newContainer(type: string, title: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type,
        pluginId: type === "document" ? "dev.note.document" : "note.core",
        parentId: rootId,
        rootId,
        sortKey: `a${sortKey}`,
        title,
        ownerId: owner.id
    });
    return id;
}

/** A browser's copy of a document: one Loro text container named `content` (ADR 0001). */
function documentPeer(peer: number): { doc: LoroDoc; write: (source: string) => Uint8Array } {
    const doc = new LoroDoc();
    doc.setPeerId(peer);
    return {
        doc,
        write(source: string) {
            const before = doc.oplogVersion();
            const text = doc.getText("content");
            text.delete(0, text.length);
            text.insert(0, source);
            doc.commit();
            return doc.export({ mode: "update", from: before });
        }
    };
}

/**
 * Applies an edit the way a client would and waits for the document to settle. `settleNow` runs the
 * pending settle instead of waiting the quiet period out, so nothing here depends on a sleep.
 */
async function edit(containerId: string, peer: ReturnType<typeof documentPeer>, source: string): Promise<void> {
    await app.server.crdtService.applyUpdate(containerId, "content", peer.write(source), `peer-${prefix}`);
    await app.server.crdtService.settleNow(containerId, "content");
}

async function titleOf(containerId: string): Promise<string> {
    const [row] = await db
        .select({ title: containers.title })
        .from(containers)
        .where(eq(containers.id, containerId))
        .limit(1);
    return row!.title;
}

async function referencesOf(containerId: string) {
    return db
        .select()
        .from(containerReferences)
        .where(eq(containerReferences.sourceContainerId, containerId))
        .orderBy(containerReferences.createdAt, containerReferences.id);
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
    containerService = new ContainerService(db, acl, new ContainerTypeRegistry(db, app.server.log), app.server.log);

    for (const user of [owner, friend, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    friend.token = await login(friend);
    stranger.token = await login(stranger);
    rootId = (await containerService.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from crdt_update where container_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(
            sql`delete from crdt_snapshot where container_id in (select id from container where owner_id in ${ids})`
        );
        // container_reference and acl_grant both cascade from the container.
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("title derivation", () => {
    it("names an Untitled document after its first heading", async () => {
        const containerId = await newContainer("document", "Untitled");
        await edit(containerId, documentPeer(101), "# Report\n\ntext");
        expect(await titleOf(containerId)).toBe("Report");
    });

    it("names a document with no title at all", async () => {
        const containerId = await newContainer("document", "");
        await edit(containerId, documentPeer(102), "# Minutes\n\ntext");
        expect(await titleOf(containerId)).toBe("Minutes");
    });

    it("never overwrites a title someone chose", async () => {
        // The decision this file exists to protect: a name typed in the sidebar outranks a heading.
        const containerId = await newContainer("document", "Q3 planning");
        await edit(containerId, documentPeer(103), "# Notes from the call\n\ntext");
        expect(await titleOf(containerId)).toBe("Q3 planning");
    });

    it("leaves a container whose CRDT layout the server does not know alone", async () => {
        const containerId = await newContainer("directory", "Untitled");
        await edit(containerId, documentPeer(104), "# Not a document\n\ntext");
        expect(await titleOf(containerId)).toBe("Untitled");
    });

    it("derives without being prompted once the burst of updates stops", async () => {
        // The debounced hook itself, rather than the deterministic `settleNow` the other tests use.
        const containerId = await newContainer("document", "Untitled");
        const peer = documentPeer(105);
        await app.server.crdtService.applyUpdate(containerId, "content", peer.write("# Debounced\n\ntext"), "peer-105");

        const deadline = Date.now() + 10_000;
        let title = await titleOf(containerId);
        while (title !== "Debounced" && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            title = await titleOf(containerId);
        }
        expect(title).toBe("Debounced");
    });
});

describe("GET /api/containers/:id/text", () => {
    it("serves the plain-text projection of a document", async () => {
        const containerId = await newContainer("document", "Untitled");
        await edit(containerId, documentPeer(201), "# Report\n\nSome **bold** text.");

        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().text).toBe("Report\n\nSome bold text.");
    });

    it("answers with nothing for a type whose projection lives in its plugin", async () => {
        const containerId = await newContainer("directory", "Some folder");
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().text).toBe("");
    });

    it("goes through the ACL guard, and hides a container the reader cannot see", async () => {
        const containerId = await newContainer("document", "Untitled");
        await edit(containerId, documentPeer(202), "# Shared\n\nbody");

        // 404 rather than 403: `view` is the weakest level, so nobody who can see the container is
        // below it, and the guard refuses to distinguish "not permitted" from "does not exist".
        const hidden = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text`,
            headers: auth(stranger.token)
        });
        expect(hidden.statusCode).toBe(404);

        await acl.replaceGrants(containerId, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);
        const permitted = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text`,
            headers: auth(friend.token)
        });
        expect(permitted.statusCode).toBe(200);
        expect(permitted.json().text).toBe("Shared\n\nbody");
    });

    it("refuses an anonymous caller", async () => {
        const containerId = await newContainer("document", "Untitled");
        const response = await app.server.inject({ method: "GET", url: `/api/containers/${containerId}/text` });
        expect(response.statusCode).toBe(401);
    });
});

describe("the container_reference mirror", () => {
    it("inserts a row per embed, and keeps the rows it already had", async () => {
        const source = await newContainer("document", "Untitled");
        const first = await newContainer("document", "First target");
        const second = await newContainer("document", "Second target");
        const peer = documentPeer(301);

        await edit(source, peer, `# Embedding\n\n!embed[${first}]\n\n!embed[${second}]{mode=link}\n`);
        const both = await referencesOf(source);
        expect(both.map((row) => row.targetContainerId).sort()).toEqual([first, second].sort());
        expect(both.find((row) => row.targetContainerId === second)?.mode).toBe("link");

        const keptId = both.find((row) => row.targetContainerId === first)!.id;
        const keptCreatedAt = both.find((row) => row.targetContainerId === first)!.createdAt;

        // Removing one embed removes exactly its row; the other is reconciled, not reinserted.
        await edit(source, peer, `# Embedding\n\n!embed[${first}]\n`);
        const remaining = await referencesOf(source);
        expect(remaining).toHaveLength(1);
        expect(remaining[0]!.targetContainerId).toBe(first);
        expect(remaining[0]!.id).toBe(keptId);
        expect(remaining[0]!.createdAt).toEqual(keptCreatedAt);
    });

    it("skips an embed whose target does not exist rather than failing the document", async () => {
        const source = await newContainer("document", "Untitled");
        const real = await newContainer("document", "Real target");
        const missing = uuidv7();

        await edit(source, documentPeer(302), `# Broken\n\n!embed[${missing}]\n\n!embed[${real}]\n`);
        const rows = await referencesOf(source);
        expect(rows.map((row) => row.targetContainerId)).toEqual([real]);
        // And the rest of the projection still ran.
        expect(await titleOf(source)).toBe("Broken");
    });

    it("empties the mirror when the last embed goes", async () => {
        const source = await newContainer("document", "Untitled");
        const target = await newContainer("document", "Target");
        const peer = documentPeer(303);

        await edit(source, peer, `!embed[${target}]\n`);
        expect(await referencesOf(source)).toHaveLength(1);

        await edit(source, peer, "just prose now\n");
        expect(await referencesOf(source)).toHaveLength(0);
    });
});

/**
 * The half of the loop guard that stops one being written (`Note.md` §3.3). The shell has a second,
 * last-resort guard at mount time; this is the one that answers before an embed exists, so a drop can
 * leave a link where an embed would have hung the renderer.
 */
describe("GET /api/containers/:id/can-embed", () => {
    async function canEmbed(containerId: string, target: string, token = owner.token): Promise<boolean> {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/can-embed?target=${target}`,
            headers: auth(token)
        });
        expect(response.statusCode).toBe(200);
        return response.json().allowed as boolean;
    }

    it("allows an embed that goes nowhere near itself", async () => {
        const page = await newContainer("document", "Page");
        const target = await newContainer("document", "Target");
        expect(await canEmbed(page, target)).toBe(true);
    });

    it("refuses a container embedding itself", async () => {
        const page = await newContainer("document", "Page");
        expect(await canEmbed(page, page)).toBe(false);
    });

    it("refuses the pair that would embed each other", async () => {
        const page = await newContainer("document", "Page");
        const other = await newContainer("document", "Other");
        // `other` already renders `page`, so `page` may not render `other`.
        await edit(other, documentPeer(401), `!embed[${page}]\n`);
        expect(await canEmbed(page, other)).toBe(false);
    });

    it("refuses a ring that closes three containers later", async () => {
        const page = await newContainer("document", "Page");
        const middle = await newContainer("document", "Middle");
        const far = await newContainer("document", "Far");

        await edit(middle, documentPeer(402), `!embed[${far}]\n`);
        await edit(far, documentPeer(403), `!embed[${page}]\n`);

        // page → middle → far → page. Nothing here is adjacent to the container asking.
        expect(await canEmbed(page, middle)).toBe(false);
    });

    it("ignores links, which mount nothing and may point anywhere", async () => {
        const page = await newContainer("document", "Page");
        const other = await newContainer("document", "Other");
        // A *reference* back to the page is a badge, not a mount, so it closes no ring.
        await edit(other, documentPeer(404), `!embed[${page}]{mode=link}\n`);
        expect(await canEmbed(page, other)).toBe(true);
    });

    it("terminates on a ring that is already in the data", async () => {
        // Two documents that embed each other, written before the check existed. The walk must
        // finish rather than following the loop forever.
        const first = await newContainer("document", "First");
        const second = await newContainer("document", "Second");
        await edit(first, documentPeer(405), `!embed[${second}]\n`);
        await edit(second, documentPeer(406), `!embed[${first}]\n`);

        const outside = await newContainer("document", "Outside");
        expect(await canEmbed(outside, first)).toBe(true);
        expect(await canEmbed(first, second)).toBe(false);
    });

    it("is refused to somebody who may not read the container asking", async () => {
        const page = await newContainer("document", "Page");
        const target = await newContainer("document", "Target");
        // 404, not 403 — the same refusal the rest of the container routes give. The answer maps the
        // embed graph, so a 403 would confirm the existence of a container to somebody who cannot
        // read it, which is the disclosure the guard exists to prevent.
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${page}/can-embed?target=${target}`,
            headers: auth(stranger.token)
        });
        expect(response.statusCode).toBe(404);
    });
});

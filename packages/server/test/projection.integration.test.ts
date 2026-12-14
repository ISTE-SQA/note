import { ContainerTree } from "@note/container-model";
import { and, eq, inArray, sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import {
    blobReferences,
    blobs,
    containerReferences,
    containerRemovals,
    containers,
    identities,
    users
} from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * What the server derives from a document's CRDT without a browser: the title, the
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
 * Applies an edit the way a client would and waits for everything it sets off to settle. `settleNow`
 * runs the pending settle instead of waiting the quiet period out, so nothing here depends on a sleep.
 *
 * **Two settles, not one.** The content settle derives the page's sections and writes their places
 * into the root's tree document (`TreeService.arrange`, with a whole-region `rebuild` first when the
 * page is new to it, which every page made by {@link newContainer} is). That write schedules a settle
 * of the *tree*, whose reconcile writes the columns from the document one row at a time. Left to its
 * timer it fired in whatever came next, and on a loaded machine (load 40–60, seconds per query) that
 * was inside the next edit: between the projection's transaction and its `arrange`, where it read the
 * new columns against the old document and put the table back under its old heading ("moves it
 * along…" failed with `['Numbers']`), or, after a rebuild, still writing keys row by row that the
 * document had since replaced (`reconcile` then found 17 rows to move). Both are put right by the
 * settle the *next* tree write schedules — 400 ms after the assertion had read the columns.
 * `settleNow` on the tree runs that settle now, behind any already running, so an edit returns with
 * the document and the columns at rest.
 */
async function edit(containerId: string, peer: ReturnType<typeof documentPeer>, source: string): Promise<void> {
    await app.server.crdtService.applyUpdate(containerId, "content", peer.write(source), `peer-${prefix}`);
    await app.server.crdtService.settleNow(containerId, "content");
    await app.server.crdtService.settleNow(rootId, "tree");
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
    containerService = app.server.containerService;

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

/**
 * Nothing a test wrote to the tree is still settling when the next one starts. A test whose last
 * structural write was not an {@link edit} — a remove, a restore, a `rebuild` — leaves a tree settle on
 * its timer, and its reconcile would otherwise run inside the next test's assertions.
 */
afterEach(async () => {
    if (rootId) {
        await app.server.crdtService.settleNow(rootId, "tree");
    }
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

    /**
     * 14 December review, L18: an upload ticket writes its reference before any bytes arrive, so a
     * reference that is not verified is only a claim — naming a private file's digest was enough to
     * read its extracted text here. Only a verified reference to a ready blob is a file's text.
     */
    it("reads a file's text only through a verified reference to a ready blob", async () => {
        const made: string[] = [];
        const fileWith = async (verified: boolean, status: "pending" | "ready"): Promise<string> => {
            const containerId = await newContainer("file", "Private.pdf");
            const blobId = uuidv7();
            made.push(blobId);
            await db.insert(blobs).values({
                id: blobId,
                sha256: `${blobId.replaceAll("-", "")}${blobId.replaceAll("-", "")}`.slice(0, 64),
                size: 1,
                contentType: "application/pdf",
                storageKey: `test/${blobId}`,
                status,
                extractionStatus: "ready",
                extractedText: "the private page",
                refcount: 1
            });
            await db.insert(blobReferences).values({ id: uuidv7(), blobId, containerId, role: "content", verified });
            return containerId;
        };
        const textOf = async (containerId: string): Promise<string> =>
            (
                await app.server.inject({
                    method: "GET",
                    url: `/api/containers/${containerId}/text`,
                    headers: auth(owner.token)
                })
            ).json().text as string;
        try {
            expect(await textOf(await fileWith(false, "ready"))).toBe("");
            expect(await textOf(await fileWith(true, "pending"))).toBe("");
            expect(await textOf(await fileWith(true, "ready"))).toBe("the private page");
        } finally {
            await db.delete(blobReferences).where(inArray(blobReferences.blobId, made));
            await db.delete(blobs).where(inArray(blobs.id, made));
        }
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
 * The half of the loop guard that stops one being written. The shell has a second,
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

/**
 * **The parts a page holds** (ADR 0011): a container filed inside a document, named by its text, goes
 * to the trash when the text stops naming it and comes back when the text names it again.
 *
 * Every test here is about a condition that keeps something *out* of the trash, because deleting
 * what somebody meant to keep is the only outcome this must not have. Nothing calls a route: the
 * settle is the whole trigger, which is the point of ADR 0011.
 */
describe("collecting the parts of a page", () => {
    async function newFile(parentId: string, contentType: string, title = "Pasted image.png"): Promise<string> {
        const id = uuidv7();
        sortKey += 1;
        await db.insert(containers).values({
            id,
            type: "file",
            pluginId: "dev.note.file",
            parentId,
            rootId,
            sortKey: `a${sortKey}`,
            title,
            ownerId: owner.id,
            config: { blobId: uuidv7(), filename: title, contentType, size: 1 }
        });
        return id;
    }

    /** A child of something other than the root, which {@link newContainer} always files there. */
    async function newChild(parentId: string, type: string, title: string): Promise<string> {
        const id = await newContainer(type, title);
        await db.update(containers).set({ parentId }).where(eq(containers.id, id));
        return id;
    }

    async function stateOf(containerId: string): Promise<{ deleted: boolean; subject: string | null }> {
        const [row] = await db
            .select({ deletedAt: containers.deletedAt, deletedBy: containers.deletedBy })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        return { deleted: row?.deletedAt !== null, subject: row?.deletedBy ?? null };
    }

    /**
     * It is a delete with **no subject**: nobody pressed anything, so it is in nobody's trash listing
     * and the retention sweep takes it on the same clock as everything else (ADR 0123).
     */
    it("takes a picture the page has stopped naming, as nobody's delete", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        const peer = documentPeer(4101);
        await edit(page, peer, `Here:\n\n!embed[${picture}]{mode=embed}\n`);
        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });

        await edit(page, peer, "Here:\n\nand gone.\n");
        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });
    });

    it("leaves one the page is still naming", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        const peer = documentPeer(4102);
        await edit(page, peer, `Still here:\n\n!embed[${picture}]{mode=embed}\n`);
        await edit(page, peer, `Still here, moved down:\n\n!embed[${picture}]{mode=embed}\n`);

        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });
    });

    /** An embed copied onto a second page makes that page a reader, and a reader is a holder. */
    it("leaves one a second page is drawing", async () => {
        const page = await newContainer("document", "Holder");
        const quoting = await newContainer("document", "Quoting");
        const picture = await newFile(page, "image/png");
        // One editor per page, and the same one both times: a second `LoroDoc` under the same peer
        // id restarts its counter, and Loro drops (1.16) or refuses (1.17) ops it has already seen.
        const peer = documentPeer(4103);
        await edit(page, peer, `!embed[${picture}]{mode=embed}\n`);
        await edit(quoting, documentPeer(4104), `Look:\n\n!embed[${picture}]{mode=embed}\n`);
        await edit(page, peer, "gone from here\n");

        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });
    });

    /** A picture pasted under a heading is filed beneath that heading's section (ADR 0011). */
    it("takes one filed under a section of the page", async () => {
        const page = await newContainer("document", "Holder");
        const peer = documentPeer(4105);
        // Two headings: a single leading one is the document's own title and makes no section.
        await edit(page, peer, "# One\n\nbody\n\n# Two\n\ntext\n");
        const [section] = await db
            .select({ id: containers.id })
            .from(containers)
            .where(and(eq(containers.parentId, page), eq(containers.type, "document.section")))
            .orderBy(containers.sortKey)
            .limit(1);
        const picture = await newFile(section!.id, "image/jpeg");
        await edit(page, peer, `# One\n\n!embed[${picture}]{mode=embed}\n\n# Two\n\ntext\n`);
        await edit(page, peer, "# One\n\nbody\n\n# Two\n\ntext\n");

        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });
    });

    /** Not a picture rule: what a page holds is what a page holds, whatever type it is. */
    it("takes a file that is not a picture", async () => {
        const page = await newContainer("document", "Holder");
        const report = await newFile(page, "application/pdf", "Report.pdf");
        const peer = documentPeer(4106);
        await edit(page, peer, `!embed[${report}]{mode=embed}\n`);
        await edit(page, peer, "gone\n");

        expect(await stateOf(report)).toEqual({ deleted: true, subject: null });
    });

    it("takes a document made on the page", async () => {
        const page = await newContainer("document", "Holder");
        const block = await newChild(page, "document", "A block");
        const peer = documentPeer(4109);
        await edit(page, peer, `!embed[${block}]{mode=embed}\n`);
        await edit(page, peer, "gone\n");

        expect(await stateOf(block)).toEqual({ deleted: true, subject: null });
    });

    it("leaves a picture that lives somewhere else", async () => {
        const page = await newContainer("document", "Holder");
        const elsewhere = await newContainer("document", "Elsewhere");
        const picture = await newFile(elsewhere, "image/png");
        const peer = documentPeer(4107);
        await edit(page, peer, `!embed[${picture}]{mode=embed}\n`);
        await edit(page, peer, "gone\n");

        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });
    });

    /**
     * **Being a part is something the text did.** A container filed under a page that the page never
     * named has no edge to lose, so nothing here can reach it — which is what keeps a document
     * somebody created under a page in the sidebar.
     */
    it("leaves what the page never held", async () => {
        const page = await newContainer("document", "Holder");
        const filed = await newChild(page, "document", "Filed here, never embedded");
        const picture = await newFile(page, "image/png");
        const peer = documentPeer(4110);
        await edit(page, peer, `!embed[${picture}]{mode=embed}\n`);
        await edit(page, peer, "gone\n");

        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });
        expect(await stateOf(filed)).toEqual({ deleted: false, subject: null });
    });

    /** Ctrl-Z, from the platform's side: the embed comes back, so the edge does, so the row does. */
    it("puts one back when the text names it again", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        const peer = documentPeer(4111);
        const held = `Here:\n\n!embed[${picture}]{mode=embed}\n`;
        await edit(page, peer, held);
        await edit(page, peer, "Here:\n\nand gone.\n");
        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });

        await edit(page, peer, held);
        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });
    });

    /**
     * `deleted_by` is the whole test on the way back. A row a *person* put in the trash is their
     * delete, and an embed of it turning up somewhere is not their undo.
     */
    it("leaves a container a person deleted in the trash", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        await containerService.remove(owner.id, picture);
        expect(await stateOf(picture)).toEqual({ deleted: true, subject: owner.id });

        await edit(page, documentPeer(4112), `!embed[${picture}]{mode=embed}\n`);
        expect(await stateOf(picture)).toEqual({ deleted: true, subject: owner.id });
    });

    /**
     * A page deleted before its last edit settled. The picture went to the trash *with* the page — no
     * subject of its own, like a collected part — and the late settle then met the embed as a new edge
     * and "put it back": restored, and lifted to the nearest live ancestor because its page was gone.
     * Reported 2026-10-02 as pasted images surviving their document in the home folder.
     */
    it("leaves a picture in the trash with its page when the page's last edit settles late", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        await containerService.remove(owner.id, page);
        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });

        await edit(page, documentPeer(4113), `Pasted:\n\n!embed[${picture}]{mode=embed}\n`);

        expect(await stateOf(picture)).toEqual({ deleted: true, subject: null });
        const [row] = await db
            .select({ parentId: containers.parentId })
            .from(containers)
            .where(eq(containers.id, picture))
            .limit(1);
        expect(row?.parentId).toBe(page);
    });

    /** And the other half: nothing a trashed page's text lets go of is collected separately either. */
    it("collects nothing from a page in the trash", async () => {
        const page = await newContainer("document", "Holder");
        const picture = await newFile(page, "image/png");
        const peer = documentPeer(4114);
        await edit(page, peer, `!embed[${picture}]{mode=embed}\n`);
        await containerService.remove(owner.id, page);
        await edit(page, peer, "gone\n");

        // Trashed with the page, at the page's own moment, so restoring the page brings it back.
        await containerService.restore(owner.id, page);
        expect(await stateOf(picture)).toEqual({ deleted: false, subject: null });
    });
});

/**
 * Sections (ADR 0011). One container per heading, nested by heading level, reconciled on every settle.
 *
 * The point of every test here is **identity**: a section is only worth being a container because
 * embeds, links and open tabs point at its id, so the assertions are mostly "this is still the same
 * row after the document changed under it".
 */
describe("section derivation", () => {
    async function sectionsOf(parentId: string) {
        return db
            .select({ id: containers.id, title: containers.title, config: containers.config })
            .from(containers)
            .where(and(eq(containers.parentId, parentId), eq(containers.type, "document.section")))
            .orderBy(containers.sortKey, containers.id);
    }

    async function titlesOf(parentId: string): Promise<string[]> {
        return (await sectionsOf(parentId)).map((row) => row.title);
    }

    it("makes one container per heading, nested by level", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(501), "# One\na\n## Inner\nb\n# Two\nc\n");

        const top = await sectionsOf(doc);
        expect(top.map((row) => row.title)).toEqual(["One", "Two"]);
        expect(await titlesOf(top[0]!.id)).toEqual(["Inner"]);
        // The path is what lets a reader find the range again in a freshly parsed outline.
        expect(top[0]!.config).toEqual({ path: [0] });
        expect((await sectionsOf(top[0]!.id))[0]!.config).toEqual({ path: [0, 0] });
    });

    /**
     * A section is not a thing to share, and the platform says so rather than letting somebody find
     * out (ADR 0112).
     *
     * A grant on one would be honoured by the guard and useless to the person holding it: the text is
     * in the document's CRDT, so the view opens *that* — and is refused. The sidebar hides the item;
     * this is the half that cannot be got around, and the message names what to share instead.
     */
    it("refuses a share of a section, because the text is the document's", async () => {
        const doc = await newContainer("document", "Doc");
        // Two headings, because a single leading one is the document's title and makes no section.
        await edit(doc, documentPeer(530), "# One\nbody\n# Two\nbody\n");
        const section = (await sectionsOf(doc))[0]!;

        const refused = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${section.id}/acl`,
            headers: auth(owner.token),
            payload: { grants: [{ subjectType: "user", subjectId: friend.id, level: "view" }] }
        });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.message).toMatch(/part of a document/i);

        // The document itself shares as anything else does, and the section comes with it.
        const allowed = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${doc}/acl`,
            headers: auth(owner.token),
            payload: { grants: [{ subjectType: "user", subjectId: friend.id, level: "view" }] }
        });
        expect(allowed.statusCode).toBe(204);
        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${section.id}`,
            headers: auth(friend.token)
        });
        expect(read.statusCode).toBe(200);

        // And clearing a grant is never refused: it is the way out of one written before this rule.
        const cleared = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${section.id}/acl`,
            headers: auth(owner.token),
            payload: { grants: [] }
        });
        expect(cleared.statusCode).toBe(204);
    });

    it("makes no section for a leading heading that is the document's title", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(502), "# Report\nintro\n## First\na\n## Second\nb\n");
        // ADR 0011's exception: the sections are the two `##`, not one "Report" holding both.
        expect(await titlesOf(doc)).toEqual(["First", "Second"]);
    });

    it("keeps a section's id when its heading is renamed", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(503);
        await edit(doc, peer, "# A\nbody\n# B\nbody\n");
        const before = await sectionsOf(doc);

        await edit(doc, peer, "# A renamed\nbody\n# B\nbody\n");
        const after = await sectionsOf(doc);
        expect(after.map((row) => row.title)).toEqual(["A renamed", "B"]);
        // Matched by position, so the row — and every embed pointing at it — survives the rename.
        expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    });

    it("keeps a section's id when its heading moves", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(504);
        await edit(doc, peer, "# A\nbody\n# B\nbody\n# C\nbody\n");
        const before = await sectionsOf(doc);
        const idOfC = before[2]!.id;

        await edit(doc, peer, "# C\nbody\n# A\nbody\n# B\nbody\n");
        const after = await sectionsOf(doc);
        expect(after.map((row) => row.title)).toEqual(["C", "A", "B"]);
        // Matched by name, so moving a section is a move rather than a delete and an insert.
        expect(after[0]!.id).toBe(idOfC);
        expect(after[0]!.config).toEqual({ path: [0] });
    });

    it("keeps the sections around an inserted one", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(505);
        await edit(doc, peer, "# A\nbody\n# C\nbody\n");
        const before = await sectionsOf(doc);

        await edit(doc, peer, "# A\nbody\n# B\nbody\n# C\nbody\n");
        const after = await sectionsOf(doc);
        expect(after.map((row) => row.title)).toEqual(["A", "B", "C"]);
        expect(after[0]!.id).toBe(before[0]!.id);
        expect(after[2]!.id).toBe(before[1]!.id);
    });

    it("removes a section, and everything under it, when its heading goes", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(506);
        await edit(doc, peer, "# A\n## Deep\nbody\n# B\nbody\n# C\nbody\n");
        const before = await sectionsOf(doc);
        const deep = (await sectionsOf(before[0]!.id))[0]!;

        await edit(doc, peer, "# B\nbody\n# C\nbody\n");
        expect(await titlesOf(doc)).toEqual(["B", "C"]);
        // The subtree is walked explicitly: `parent_id` carries no foreign key, so a child of a
        // deleted section would otherwise be left pointing at an id that no longer exists.
        const [orphan] = await db.select().from(containers).where(eq(containers.id, deep.id));
        expect(orphan).toBeUndefined();
    });

    it("tells every copy that a removed heading's section is gone, empty headings included", async () => {
        // Reported as: a page with a run of empty headings, deleted, kept every one of them in the
        // sidebar. The rows were gone; what reaches a copy is the removals log, and nothing wrote to it.
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(513);
        await edit(doc, peer, "text\n#\n#\n## \n#\nmore\n");
        const top = await sectionsOf(doc);
        expect(top.map((row) => row.title)).toEqual(["", "", ""]);
        const nested = await sectionsOf(top[1]!.id);
        const gone = [...top, ...nested].map((row) => row.id);
        const link = await newContainer("link", "");
        await db.update(containers).set({ linkTargetId: top[0]!.id }).where(eq(containers.id, link));

        await edit(doc, peer, "text\nmore\n");
        expect(await titlesOf(doc)).toEqual([]);
        const removed = await db
            .select({ containerId: containerRemovals.containerId })
            .from(containerRemovals)
            .where(inArray(containerRemovals.containerId, [...gone, link]));
        // The link went with its target, by the cascade, and is announced like the rest.
        expect(new Set(removed.map((row) => row.containerId))).toEqual(new Set([...gone, link]));
    });

    it("rescues content a person put under a heading that was deleted", async () => {
        // Losing a table because a line of markdown changed would be silent data loss caused by
        // something unrelated. It comes out to where the section was instead.
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(512);
        await edit(doc, peer, "# A\nbody\n# B\nbody\n# C\nbody\n");
        const [a] = await sectionsOf(doc);

        const table = await newContainer("table", "A table");
        await db.update(containers).set({ parentId: a!.id }).where(eq(containers.id, table));

        await edit(doc, peer, "# B\nbody\n# C\nbody\n");
        const [survivor] = await db.select().from(containers).where(eq(containers.id, table));
        expect(survivor?.parentId).toBe(doc);
        expect(survivor?.deletedAt).toBeNull();
    });

    it("re-nests a section when its heading level changes", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(507);
        await edit(doc, peer, "# A\nbody\n# B\nbody\n# C\nbody\n");
        await edit(doc, peer, "# A\nbody\n## B\nbody\n# C\nbody\n");

        // `B` is now inside `A`, so it is no longer a child of the document.
        const top = await sectionsOf(doc);
        expect(top.map((row) => row.title)).toEqual(["A", "C"]);
        expect(await titlesOf(top[0]!.id)).toEqual(["B"]);
    });

    /**
     * The title exception is not a one-off at creation: it applies on every settle, so editing a
     * document down to a single top-level heading *removes* the section that heading had, and adding
     * a second one brings it back. Both directions were mistakes in the first draft of these tests,
     * which is a fair sign they will be mistakes in reading the code later.
     */
    it("drops a section when its heading becomes the document's only top-level one", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(510);
        await edit(doc, peer, "# A\nbody\n# B\nbody\n");
        expect(await titlesOf(doc)).toEqual(["A", "B"]);

        // `# A` is now the first content and the only heading at its level: it is the title.
        await edit(doc, peer, "# A\nbody\n");
        expect(await titlesOf(doc)).toEqual([]);
    });

    it("promotes the subsections of a heading that becomes the title", async () => {
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(511);
        await edit(doc, peer, "# A\n## Inner\nbody\n# B\nbody\n");
        const [a] = await sectionsOf(doc);
        expect(await titlesOf(a!.id)).toEqual(["Inner"]);

        await edit(doc, peer, "# A\n## Inner\nbody\n");
        // `A` is the title now, so `Inner` is a child of the document rather than of a section.
        expect(await titlesOf(doc)).toEqual(["Inner"]);
    });

    it("leaves a document with no headings with no sections", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(508), "just prose\n");
        expect(await titlesOf(doc)).toEqual([]);
    });

    it("does not disturb the containers a document already holds", async () => {
        // A table created by `/table` is a child of the document too, and is not a section.
        const doc = await newContainer("document", "Doc");
        const table = await newContainer("table", "A table");
        await db.update(containers).set({ parentId: doc }).where(eq(containers.id, table));

        await edit(doc, documentPeer(509), "# One\nbody\n# Two\nbody\n");
        expect(await titlesOf(doc)).toEqual(["One", "Two"]);
        const [survivor] = await db.select().from(containers).where(eq(containers.id, table));
        expect(survivor?.parentId).toBe(doc);
    });
});

/**
 * What a section *holds* (ADR 0011). A heading has an id; this is the half that puts the
 * table written under that heading inside it, so the tree says what the page says.
 */
describe("sections hold what is written under them", () => {
    async function childrenOf(parentId: string) {
        return db
            .select({
                id: containers.id,
                title: containers.title,
                type: containers.type,
                sortKey: containers.sortKey
            })
            .from(containers)
            .where(eq(containers.parentId, parentId))
            .orderBy(containers.sortKey, containers.id);
    }

    /** A table of this document's own, as `/table` makes one: a child of the document. */
    async function tableIn(documentId: string, title: string): Promise<string> {
        const id = await newContainer("table", title);
        await db.update(containers).set({ parentId: documentId }).where(eq(containers.id, id));
        return id;
    }

    const embed = (id: string): string => `!embed[${id}]{mode=embed}`;

    it("puts an embedded container under the heading it is written below", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        await edit(doc, documentPeer(520), `# Title\nintro\n\n## Carries\n${embed(table)}\n\n## Editing\nbody\n`);

        const top = await childrenOf(doc);
        expect(top.map((row) => row.title)).toEqual(["Carries", "Editing"]);
        expect((await childrenOf(top[0]!.id)).map((row) => row.title)).toEqual(["Numbers"]);
    });

    it("orders a level the way the document does, without two children sharing a key", async () => {
        const doc = await newContainer("document", "Doc");
        // One table before the first heading, so it stays at document level beside the sections —
        // which is exactly where the two independent key sequences used to collide.
        const loose = await tableIn(doc, "Loose");
        const under = await tableIn(doc, "Under");
        await edit(doc, documentPeer(521), `# Title\nintro\n\n${embed(loose)}\n\n## Carries\n${embed(under)}\nbody\n`);

        const top = await childrenOf(doc);
        expect(top.map((row) => row.title)).toEqual(["Loose", "Carries"]);
        expect(new Set(top.map((row) => row.sortKey)).size).toBe(top.length);
        expect((await childrenOf(top[1]!.id)).map((row) => row.title)).toEqual(["Under"]);
    });

    it("keeps two embeds under one heading in the order the text puts them", async () => {
        const doc = await newContainer("document", "Doc");
        const first = await tableIn(doc, "First");
        const second = await tableIn(doc, "Second");
        // Written second-then-first, so passing this cannot be an accident of creation order.
        await edit(doc, documentPeer(522), `# Title\nintro\n\n## Carries\n${embed(second)}\n${embed(first)}\n`);

        const [carries] = await childrenOf(doc);
        expect((await childrenOf(carries!.id)).map((row) => row.title)).toEqual(["Second", "First"]);
    });

    it("moves it along when its embed moves to another heading", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        const peer = documentPeer(523);
        await edit(doc, peer, `# Title\n\n## One\n${embed(table)}\n\n## Two\nbody\n`);
        const before = await childrenOf(doc);
        expect((await childrenOf(before[0]!.id)).map((row) => row.title)).toEqual(["Numbers"]);

        await edit(doc, peer, `# Title\n\n## One\nbody\n\n## Two\n${embed(table)}\n`);
        const after = await childrenOf(doc);
        expect((await childrenOf(after[0]!.id)).map((row) => row.title)).toEqual([]);
        expect((await childrenOf(after[1]!.id)).map((row) => row.title)).toEqual(["Numbers"]);
    });

    it("leaves a container that lives somewhere else where it is", async () => {
        // An embed is a reference. This table is kept in a folder and merely shown on the page, so
        // the page has no business moving it — however many documents embed it.
        const doc = await newContainer("document", "Doc");
        const elsewhere = await newContainer("table", "Shared");
        await edit(doc, documentPeer(524), `# Title\n\n## Carries\n${embed(elsewhere)}\n`);

        const [row] = await db.select().from(containers).where(eq(containers.id, elsewhere));
        expect(row?.parentId).toBe(rootId);
        const [carries] = await childrenOf(doc);
        expect(await childrenOf(carries!.id)).toEqual([]);
    });

    it("does not move anything for a link", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        // A link is a badge that mounts nothing, so it says where a container is mentioned, not
        // where it lives.
        await edit(doc, documentPeer(525), `# Title\n\n## Carries\n!embed[${table}]{mode=link}\n`);

        const [row] = await db.select().from(containers).where(eq(containers.id, table));
        expect(row?.parentId).toBe(doc);
    });
});

/**
 * The other half of the two tests above: a section is a container, and a container's placement lives
 * in its root's tree document (ADR 0003) rather than in `parent_id` alone.
 *
 * This is the bug they were written without. The projection filed an embedded picture under the
 * heading it was written below — in SQL, and nowhere else — so the tree document went on saying the
 * picture was a child of the page. The next settle of that document compared the two, believed the
 * node, and moved the picture back out; the text put it back the next time somebody typed. Two
 * authorities, disagreeing for ever, which reads as a picture that will not stay where it is dropped.
 */
describe("a page's structure is in the tree document too", () => {
    const embed = (id: string): string => `!embed[${id}]{mode=embed}`;

    async function placements(): Promise<Map<string, string | null>> {
        const doc = await app.server.crdtService.document(rootId, "tree");
        return new Map(
            new ContainerTree(doc, rootId).placements().map((placement) => [placement.containerId, placement.parentId])
        );
    }

    async function parentOf(containerId: string): Promise<string | null> {
        const [row] = await db
            .select({ parentId: containers.parentId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        return row?.parentId ?? null;
    }

    async function tableIn(documentId: string, title: string): Promise<string> {
        const id = await newContainer("table", title);
        await db.update(containers).set({ parentId: documentId }).where(eq(containers.id, id));
        return id;
    }

    it("places the sections it derives, and what is written under them", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        await edit(doc, documentPeer(530), `# Title\n\n## Carries\n${embed(table)}\n`);

        const section = await parentOf(table);
        expect(section).not.toBe(doc);
        const held = await placements();
        expect(held.get(section!)).toBe(doc);
        expect(held.get(table)).toBe(section);
    });

    it("keeps an embed under its heading when the tree settles", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        // The rows here are inserted rather than created, so the document has never heard of them.
        // Built first, because a tree document that knows nothing about a page cannot disagree with
        // it — and a peer's tree, which is what this is standing in for, knows the whole root.
        await app.server.treeService.rebuild(rootId);

        await edit(doc, documentPeer(531), `# Title\n\n## Carries\n${embed(table)}\n`);
        const section = await parentOf(table);
        // `edit` has let the tree settle, so this is already after one reconcile: had it undone the
        // filing, the table would be back under the page here.
        expect(section).not.toBe(doc);

        // What runs after any peer's structural update: the columns are written from the document.
        // With the document told nothing, this is the step that used to undo the filing.
        const changes = await app.server.treeService.reconcile(rootId);

        expect(await parentOf(table)).toBe(section);
        expect(changes.filter((change) => change.containerId === table)).toEqual([]);
    });

    it("takes a heading's node out when the heading goes, and hands back what it held", async () => {
        const doc = await newContainer("document", "Doc");
        const table = await tableIn(doc, "Numbers");
        const peer = documentPeer(532);
        await edit(doc, peer, `# Title\n\n## Carries\n${embed(table)}\n`);
        const section = await parentOf(table);
        expect(section).not.toBe(doc);

        await edit(doc, peer, `# Title\n\n${embed(table)}\n`);

        expect(await parentOf(table)).toBe(doc);
        const held = await placements();
        expect(held.has(section!)).toBe(false);
        expect(held.get(table)).toBe(doc);
        // And the settle that follows agrees with the columns, rather than moving anything back.
        expect(await app.server.treeService.reconcile(rootId)).toEqual([]);
    });

    it("says nothing to the tree about a page that has no structure", async () => {
        // A structural write per burst of typing would put every open document's root on the sync
        // bus every few seconds. A page with no headings, no fenced blocks and nothing of its own
        // has nothing to say, and most pages are that.
        const doc = await newContainer("document", "Doc");
        const peer = documentPeer(533);
        await edit(doc, peer, "# Title\n\njust words\n");
        const before = await app.server.crdtService.logPosition(rootId, "tree");

        await edit(doc, peer, "# Title\n\njust more words\n");

        expect(await app.server.crdtService.logPosition(rootId, "tree")).toBe(before);
    });
});

/**
 * The projection door (ADR 0036) — the part of it the platform answers by itself.
 *
 * What is *not* here is the RPC half: dispatching to a plugin service needs an installed plugin with
 * a backend, which is `plugin-service.integration.test.ts`'s subject. These are the four branches the
 * platform owns and the two fallbacks around them, which are what every reader gets when no plugin is
 * involved — and what a fresh instance with no plugins installed gets for everything.
 */
describe("the text projection door", () => {
    async function project(containerId: string, token = owner.token) {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text`,
            headers: auth(token)
        });
        return { status: response.statusCode, body: response.json() as { text: string; source: string } };
    }

    it("says when it does not know the type, rather than answering with the title", async () => {
        // A type no installed plugin declares. The text is the container's name, and a caller that
        // only read `text` would report a container whose content is the word "Widget" — which is
        // why `source` exists and why this case is `unknown` rather than `title`.
        //
        // The difference is not cosmetic. The indexer treats `unknown` as *no answer* and leaves the
        // row it already has, because a plugin that is disabled on this instance for a moment must
        // not be able to rewrite every one of its containers as a bare title and stamp them current.
        const containerId = await newContainer("gadget", "Widget");
        const { body } = await project(containerId);
        expect(body).toMatchObject({ text: "Widget", source: "unknown" });
    });

    it("answers a container that holds things with what is in it", async () => {
        const folder = await newContainer("directory", "Papers");
        const child = await containerService.create(owner.id, {
            type: "directory",
            parentId: folder,
            title: "Drafts",
            icon: null,
            config: null,
            linkTo: null
        });
        const { body } = await project(folder);
        expect(body.source).toBe("children");
        expect(body.text).toContain("Drafts");
        // Titles and types, not ids: this text is what the index would store and what a person would
        // read. `read_container` repeats the walk with ids on, because a model navigates by them.
        expect(body.text).not.toContain(child.id);
    });

    it("follows a link to what it points at, rather than answering with the link's own name", async () => {
        const target = await newContainer("document", "Untitled");
        await edit(target, documentPeer(310), "# Target\n\nthe real body");
        const link = uuidv7();
        sortKey += 1;
        await db.insert(containers).values({
            id: link,
            type: "link",
            pluginId: "note.core",
            parentId: rootId,
            rootId,
            sortKey: `a${sortKey}`,
            title: "A second name",
            ownerId: owner.id,
            linkTargetId: target
        });

        const { body } = await project(link);
        expect(body.source).toBe("document");
        expect(body.text).toContain("the real body");
    });

    it("re-reads a document after it changes, rather than serving what it cached", async () => {
        const containerId = await newContainer("document", "Untitled");
        const peer = documentPeer(311);
        await edit(containerId, peer, "# First\n\nbefore");
        expect((await project(containerId)).body.text).toContain("before");

        // The cache is keyed on `updatedAt` and dropped on the settle hook, and this is the assertion
        // that says so: without either, the second read answers with the first read's text.
        await edit(containerId, peer, "# Second\n\nafter");
        const second = await project(containerId);
        expect(second.body.text).toContain("after");
        expect(second.body.text).not.toContain("before");
    });

    it("refuses a reader who may not see the container", async () => {
        const containerId = await newContainer("document", "Untitled");
        await edit(containerId, documentPeer(312), "# Private\n\nbody");
        // 404 rather than 403, as everywhere: `view` is the weakest level, so the guard refuses to
        // distinguish "not permitted" from "does not exist".
        expect((await project(containerId, stranger.token)).status).toBe(404);
    });

    it("refuses a projection ticket that belongs to no walk", async () => {
        const containerId = await newContainer("document", "Untitled");
        // A user presenting one is not composing anything, so it is ignored rather than refused —
        // the ticket is a *service*'s way of spending from a walk the platform is holding, and a
        // browser has no walk. What must not happen is that presenting one widens anything.
        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/text?ticket=pt_1_invented`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().source).toBe("document");
    });
});

/**
 * The bug this suite was written around and did not have (2026-08-19): **a second process, which
 * heard nothing.**
 *
 * `TextProjectionService` cached a leaf projection with no expiry, keyed on the container's own
 * `updatedAt`, on the grounds that a change bumps the key and the settle hook drops the entry. A CRDT
 * edit bumps neither: it writes to `crdt_update`, not to `container`, and the settle hook belongs to
 * the process that received it. An instance that had projected a document once therefore went on
 * answering with the text it saw then, for as long as it ran — and since `SearchService.index` reads
 * through this door and stamps the row with the container's timestamp, the blank it wrote looked
 * current and no sweep ever came back to it. A document edited on one instance and swept on another
 * was silently unfindable, which is how it surfaced: as `search.integration.test.ts` failing about
 * two full-suite runs in ten, a different assertion each time and always a missing hit.
 *
 * A second `buildApp` over the same database is a second instance in every way that matters here: its
 * own `CrdtService`, its own registry, its own projection cache, and no hook into the first one's.
 */
describe("a second instance, which heard nothing", () => {
    let other: App;

    beforeAll(async () => {
        other = await buildApp(config, { db });
    });

    afterAll(async () => {
        await other?.close();
    });

    it("re-reads a document the other instance changed, and does not index it as blank", async () => {
        const containerId = await newContainer("document", "Shared");
        const peer = documentPeer(320);

        // The second instance looks first, while there is nothing there. This is the read that used
        // to poison it: an exact-looking entry, cached forever, for a container about to change.
        expect((await other.server.textProjection.projectForIndex(containerId)).text).toBe("");

        await edit(containerId, peer, "# Later\n\nokapi in the open");

        // For a person, through the door: the answer is the document, not the cache.
        const read = await other.server.textProjection.project(owner.id, containerId);
        expect(read.source).toBe("document");
        expect(read.text).toContain("okapi");

        // And for the indexer, which is the one that leaves a mark. Its row has to carry the words
        // whoever wrote them never told this process about.
        await other.server.searchService.index(containerId);
        const [row] = await db.execute<{ body: string }>(
            sql`select body from search_document where container_id = ${containerId}::uuid`
        );
        expect(row?.body).toContain("okapi");
    });

    it("derives for the indexer rather than reading a memo, whatever the type", async () => {
        // The CRDT branch is keyed exactly, on the log position it was read at. The others cannot be
        // — a listing is about the *children*, and nothing in the folder's own row moves when one
        // arrives — so they are cached for a minute and no longer called exact.
        //
        // Which leaves the indexer, whose row outlives the process that wrote it and is what every
        // search answers from. It takes the door marked `projectForIndex`, and that door derives.
        const folder = await newContainer("directory", "Slow to hear");
        expect((await other.server.textProjection.projectForIndex(folder)).text).toBe("");

        await containerService.create(owner.id, {
            type: "directory",
            parentId: folder,
            title: "Arrived later",
            icon: null,
            config: null,
            linkTo: null
        });

        const listing = await other.server.textProjection.projectForIndex(folder);
        expect(listing.source).toBe("children");
        expect(listing.text).toContain("Arrived later");
    });
});

/**
 * Fenced code blocks as containers (ADR 0084).
 *
 * The same question as the sections above and a harder one: a heading has a name to be recognised by
 * and most fences do not, so identity rests on a digest of the block's own text. Every test here is
 * "the row is still the same row after the document changed under it", because a code block is only
 * worth being a container if the things pointing at its id keep working.
 */
describe("code block derivation", () => {
    async function blocksOf(parentId: string) {
        return db
            .select({ id: containers.id, title: containers.title, config: containers.config })
            .from(containers)
            .where(and(eq(containers.parentId, parentId), eq(containers.type, "document.code")))
            .orderBy(containers.sortKey, containers.id);
    }

    it("makes one container per fence, titled by its language", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(601), "intro\n\n```ts\nconst one = 1;\n```\n\n```sql\nselect 1;\n```\n");

        const blocks = await blocksOf(doc);
        expect(blocks.map((row) => row.title)).toEqual(["ts", "sql"]);
        // The index is what lets a reader find the fence again in a freshly parsed document.
        expect(blocks.map((row) => (row.config as { index: number }).index)).toEqual([0, 1]);
    });

    it("takes the name written after the language on the fence", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(602), "```ts deploy script\nrun();\n```\n");
        expect((await blocksOf(doc)).map((row) => row.title)).toEqual(["deploy script"]);
    });

    it("files a fence under the heading it is written below", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(603), "# One\n\n```ts\na();\n```\n\n# Two\n\n```sql\nselect 2;\n```\n");

        const sections = await db
            .select({ id: containers.id, title: containers.title })
            .from(containers)
            .where(and(eq(containers.parentId, doc), eq(containers.type, "document.section")))
            .orderBy(containers.sortKey, containers.id);
        expect(sections.map((row) => row.title)).toEqual(["One", "Two"]);
        expect((await blocksOf(doc)).length).toBe(0);
        expect((await blocksOf(sections[0]!.id)).map((row) => row.title)).toEqual(["ts"]);
        expect((await blocksOf(sections[1]!.id)).map((row) => row.title)).toEqual(["sql"]);
    });

    /**
     * The reason for the digest. A block matched by position alone would hand its id to whatever
     * fence ended up in its slot, so inserting one at the top of a page would break every embed below
     * it — silently, and in a way that only shows up when somebody opens the embed.
     */
    it("keeps a block's id when another is inserted above it", async () => {
        const doc = await newContainer("document", "Doc");
        const peer604 = documentPeer(604);
        await edit(doc, peer604, "```ts\nconst kept = 1;\n```\n");
        const before = await blocksOf(doc);
        expect(before).toHaveLength(1);

        await edit(doc, peer604, "```sql\nselect 1;\n```\n\n```ts\nconst kept = 1;\n```\n");
        const after = await blocksOf(doc);
        expect(after.map((row) => row.title)).toEqual(["sql", "ts"]);
        expect(after[1]!.id).toBe(before[0]!.id);
        // …and its locator moved with it, or the view would render the wrong fence.
        expect((after[1]!.config as { index: number }).index).toBe(1);
    });

    it("keeps a block's id when its code is edited", async () => {
        const doc = await newContainer("document", "Doc");
        const peer605 = documentPeer(605);
        await edit(doc, peer605, "```ts\nconst one = 1;\n```\n");
        const before = await blocksOf(doc);

        await edit(doc, peer605, "```ts\nconst one = 1;\nconst two = 2;\n```\n");
        const after = await blocksOf(doc);
        expect(after).toHaveLength(1);
        expect(after[0]!.id).toBe(before[0]!.id);
    });

    it("keeps a named block's id when it is moved and edited at once", async () => {
        const doc = await newContainer("document", "Doc");
        const peer606 = documentPeer(606);
        await edit(doc, peer606, "```ts build\nold();\n```\n\n```sql\nselect 1;\n```\n");
        const before = await blocksOf(doc);
        expect(before.map((row) => row.title)).toEqual(["build", "sql"]);

        // Both changed: only the name can still recognise it, which is what naming a fence buys.
        await edit(doc, peer606, "```sql\nselect 1;\n```\n\n```ts build\nnew();\n```\n");
        const after = await blocksOf(doc);
        expect(after.map((row) => row.title)).toEqual(["sql", "build"]);
        expect(after[1]!.id).toBe(before[0]!.id);
    });

    it("drops the row when the fence is deleted", async () => {
        const doc = await newContainer("document", "Doc");
        const peer607 = documentPeer(607);
        await edit(doc, peer607, "```ts\na();\n```\n\n```sql\nselect 1;\n```\n");
        expect(await blocksOf(doc)).toHaveLength(2);

        await edit(doc, peer607, "```sql\nselect 1;\n```\n");
        expect((await blocksOf(doc)).map((row) => row.title)).toEqual(["sql"]);
    });

    it("leaves a document with no fences with no code blocks", async () => {
        const doc = await newContainer("document", "Doc");
        await edit(doc, documentPeer(608), "# Prose\n\nWith `inline code` in it, which is not a block.\n");
        expect(await blocksOf(doc)).toHaveLength(0);
    });
});

import type { Blob, ContainerExportDeclaration, PluginRpcEnvelope } from "@note/protocol";
import { eq, inArray, sql } from "drizzle-orm";
import { Readable } from "node:stream";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobReferences, blobs, containers, exportJobs, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The export path (ADR 0006), minus the browser: creating a job checks permission and
 * queues it, the render service collects it with a shared secret, and the render token it is given
 * can read exactly one container, by GET, and nothing else.
 *
 * Chromium is deliberately absent. The renderer's own behaviour is a separate concern; what has to
 * hold here is the contract it talks to and the credential it is handed, and both are reachable by
 * calling the internal callbacks directly.
 */
const prefix = `export-${Date.now()}`;
/** The shared secret the internal callbacks are authenticated by, put into this app's config below. */
const renderServiceToken = "test-render-service-token";
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containerService: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };
let rootId = "";
let sortKey = 0;

/** Blob rows the stubbed {@link BlobService.store} created, deleted in `afterAll`. */
const storedBlobIds: string[] = [];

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
const asRenderService = () => ({ authorization: `Bearer ${renderServiceToken}` });

async function newContainer(title: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: rootId,
        rootId,
        sortKey: `a${sortKey}`,
        title,
        ownerId: owner.id
    });
    return id;
}

/** Queues an export as `user` and returns the job. */
async function requestExport(containerId: string, token: string, mimeType = "application/pdf") {
    return app.server.inject({
        method: "POST",
        url: `/api/containers/${containerId}/export`,
        headers: auth(token),
        payload: { mimeType }
    });
}

/**
 * A blob referenced by a container, through the same stubbed `store` the completion path uses — so
 * the row and its reference are real and only the bucket is absent. Returns the blob id.
 */
async function storeBlob(containerId: string, content: string): Promise<string> {
    const blob = await app.server.blobService.store(new TextEncoder().encode(content), "application/pdf", {
        containerId,
        role: "export",
        uploadedBy: owner.id
    });
    return blob.id;
}

/** Collects the job the way the render service does, and with it the render token. */
async function collect(jobId: string) {
    const response = await app.server.inject({
        method: "GET",
        url: `/api/internal/render/jobs/${jobId}`,
        headers: asRenderService()
    });
    expect(response.statusCode).toBe(200);
    return response.json() as { jobId: string; containerId: string; mimeType: string; url: string; token: string };
}

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        // Nothing listens here, so `BullJobs.connect` falls back to in-process jobs: the queue is
        // then exact for `idle()`, and a test can never leave a job behind in the dev instance's
        // Redis for a real worker to pick up later.
        REDIS_URL: "redis://127.0.0.1:6399",
        PUBLIC_ORIGIN: "http://localhost:4242",
        RENDER_SERVICE_TOKEN: renderServiceToken,
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    containerService = app.server.containerService;

    /**
     * The one seam in this suite. `BlobService.store` puts bytes in the bucket, and a test that
     * needed a live object store to prove that an export job reaches `done` would be testing
     * somebody else's workpackage over the network. The row it writes is real, because
     * `export_job.blob_id` is a foreign key and the completion has to survive it.
     */
    app.server.blobService.store = async (bytes, contentType, options): Promise<Blob> => {
        const id = uuidv7();
        const blob = {
            id,
            sha256: id.replaceAll("-", "").padEnd(64, "0"),
            size: bytes.byteLength,
            contentType,
            storageKey: `test/${id}`,
            status: "ready" as const,
            safety: options.safety ?? ("safe" as const),
            extractionStatus: "unsupported" as const,
            refcount: 1,
            uploadedBy: options.uploadedBy ?? null
        };
        await db.insert(blobs).values(blob);
        await db
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId: id, containerId: options.containerId, role: options.role });
        storedBlobIds.push(id);
        return {
            id,
            sha256: blob.sha256,
            size: blob.size,
            contentType,
            status: "ready",
            safety: blob.safety,
            extractionStatus: "unsupported",
            createdAt: new Date().toISOString()
        };
    };

    for (const user of [owner, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    stranger.token = await login(stranger);
    rootId = (await containerService.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        // export_job and blob_reference cascade from the container; the blob rows themselves do not.
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        if (storedBlobIds.length > 0) {
            await db.delete(blobs).where(inArray(blobs.id, storedBlobIds));
        }
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("POST /api/containers/:id/export", () => {
    it("accepts the request with 202 and a queued job", async () => {
        const containerId = await newContainer("Quarterly report");
        const response = await requestExport(containerId, owner.token);

        expect(response.statusCode).toBe(202);
        const job = response.json();
        expect(job.containerId).toBe(containerId);
        expect(job.mimeType).toBe("application/pdf");
        expect(job.status).toBe("queued");
        expect(job.blobId).toBeNull();
        expect(job.finishedAt).toBeNull();

        const [row] = await db.select().from(exportJobs).where(eq(exportJobs.id, job.id));
        expect(row?.requestedBy).toBe(owner.id);
    });

    it("hides a container the requester cannot see", async () => {
        const containerId = await newContainer("Private");
        // 404 rather than 403, like every other `view` refusal: the guard does not distinguish "not
        // permitted" from "does not exist".
        const response = await requestExport(containerId, stranger.token);
        expect(response.statusCode).toBe(404);
    });

    it("refuses an anonymous caller", async () => {
        const containerId = await newContainer("Anonymous");
        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${containerId}/export`,
            payload: { mimeType: "application/pdf" }
        });
        expect(response.statusCode).toBe(401);
    });
});

describe("GET /api/exports/:id", () => {
    it("is readable by anyone who can view the container, and by nobody else", async () => {
        const containerId = await newContainer("Followed");
        const job = (await requestExport(containerId, owner.token)).json();

        const mine = await app.server.inject({
            method: "GET",
            url: `/api/exports/${job.id}`,
            headers: auth(owner.token)
        });
        expect(mine.statusCode).toBe(200);
        expect(mine.json().status).toBe("queued");

        const theirs = await app.server.inject({
            method: "GET",
            url: `/api/exports/${job.id}`,
            headers: auth(stranger.token)
        });
        expect(theirs.statusCode).toBe(404);
    });
});

describe("the render service's callbacks", () => {
    it("refuses a caller without the shared secret", async () => {
        const containerId = await newContainer("Secret");
        const job = (await requestExport(containerId, owner.token)).json();

        const anonymous = await app.server.inject({ method: "GET", url: `/api/internal/render/jobs/${job.id}` });
        expect(anonymous.statusCode).toBe(401);

        const wrong = await app.server.inject({
            method: "GET",
            url: `/api/internal/render/jobs/${job.id}`,
            headers: { authorization: "Bearer not-the-render-service" }
        });
        expect(wrong.statusCode).toBe(403);

        // A user's own access token is not a render service credential either.
        const asUser = await app.server.inject({
            method: "GET",
            url: `/api/internal/render/jobs/${job.id}`,
            headers: auth(owner.token)
        });
        expect(asUser.statusCode).toBe(403);
    });

    /**
     * The guard used to be a preHandler, which runs after the body is parsed — and the result's body
     * is buffered whole, up to `MAX_UPLOAD_BYTES`, so an unauthenticated caller made this process hold
     * that much before being refused (security review 2026-12-14, L20).
     */
    it("refuses a result without the shared secret before reading its body", async () => {
        const containerId = await newContainer("Unread");
        const job = (await requestExport(containerId, owner.token)).json();
        const chunk = Buffer.alloc(16 * 1024, 0x61);
        const total = 64 * chunk.length;
        let pulled = 0;
        async function* body() {
            for (let sent = 0; sent < total; sent += chunk.length) {
                pulled += chunk.length;
                yield chunk;
            }
        }
        const refused = await app.server.inject({
            method: "POST",
            url: `/api/internal/render/jobs/${job.id}/result`,
            headers: { "content-type": "application/octet-stream", "content-length": String(total) },
            payload: Readable.from(body())
        });
        expect(refused.statusCode).toBe(401);
        expect(pulled).toBeLessThan(total);
    });

    it("hands out the page to load, and moves the job to running", async () => {
        const containerId = await newContainer("Collected");
        const job = (await requestExport(containerId, owner.token, "image/png")).json();

        const details = await collect(job.id);
        expect(details.containerId).toBe(containerId);
        expect(details.mimeType).toBe("image/png");

        const url = new URL(details.url);
        expect(url.origin).toBe(new URL(config.PUBLIC_ORIGIN).origin);
        expect(url.pathname).toBe(`/export/${containerId}`);
        expect(url.searchParams.get("type")).toBe("image/png");
        expect(url.searchParams.get("token")).toBe(details.token);

        const [row] = await db.select().from(exportJobs).where(eq(exportJobs.id, job.id));
        expect(row?.status).toBe("running");
    });

    it("stores the rendered bytes as a blob and completes the job", async () => {
        const containerId = await newContainer("Rendered");
        const job = (await requestExport(containerId, owner.token)).json();
        await collect(job.id);

        const bytes = Buffer.from("%PDF-1.7\nnot really a pdf\n");
        const result = await app.server.inject({
            method: "POST",
            url: `/api/internal/render/jobs/${job.id}/result`,
            headers: { ...asRenderService(), "content-type": "application/octet-stream" },
            payload: bytes
        });
        expect(result.statusCode).toBe(200);
        const completed = result.json();
        expect(completed.status).toBe("done");
        expect(completed.blobId).not.toBeNull();
        expect(completed.finishedAt).not.toBeNull();

        const [row] = await db.select().from(blobs).where(eq(blobs.id, completed.blobId));
        expect(row?.contentType).toBe("application/pdf");
        expect(row?.size).toBe(bytes.byteLength);

        const followed = await app.server.inject({
            method: "GET",
            url: `/api/exports/${job.id}`,
            headers: auth(owner.token)
        });
        expect(followed.json().blobId).toBe(completed.blobId);
    });

    it("records a failure as prose the requester can read", async () => {
        const containerId = await newContainer("Failed");
        const job = (await requestExport(containerId, owner.token, "image/svg+xml")).json();
        await collect(job.id);

        const reported = await app.server.inject({
            method: "POST",
            url: `/api/internal/render/jobs/${job.id}/failure`,
            headers: asRenderService(),
            payload: { error: "SVG export is not available for this container" }
        });
        expect(reported.statusCode).toBe(200);
        expect(reported.json().status).toBe("failed");
        expect(reported.json().error).toBe("SVG export is not available for this container");
        expect(reported.json().blobId).toBeNull();
    });
});

describe("the render token", () => {
    it("reads the container it names", async () => {
        const containerId = await newContainer("Scoped");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}`,
            headers: auth(token)
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().id).toBe(containerId);
    });

    it("is refused for any other container, even one the same user owns", async () => {
        const containerId = await newContainer("Scoped");
        const sibling = await newContainer("Not this one");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        // The owner's own access token reads the sibling perfectly well; the render token may not,
        // and that is the whole point of it — the narrowing is in the credential, not in the ACL.
        const permitted = await app.server.inject({
            method: "GET",
            url: `/api/containers/${sibling}`,
            headers: auth(owner.token)
        });
        expect(permitted.statusCode).toBe(200);

        const scoped = await app.server.inject({
            method: "GET",
            url: `/api/containers/${sibling}`,
            headers: auth(token)
        });
        expect(scoped.statusCode).toBe(403);
    });

    it("is refused on anything that is not a GET", async () => {
        const containerId = await newContainer("Read only");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        const write = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${containerId}`,
            headers: auth(token),
            payload: { title: "Renamed by a render" }
        });
        expect(write.statusCode).toBe(403);

        // Including asking for another export, which would otherwise be a way to mint itself a fresh
        // token every five minutes.
        const again = await requestExport(containerId, token);
        expect(again.statusCode).toBe(403);
    });

    /**
     * A file container's export *is* its bytes, so the blob routes are the one place where the uuid in
     * the path is not the scoped container. The authority there comes from the `containerId` query
     * parameter, which is what this checks — and a blob the container does not reference is still a
     * 404, because `BlobService` looks for the joining reference either way (ADR 0005).
     */
    it("reads a blob of its own container, and no other container's", async () => {
        const containerId = await newContainer("Has bytes");
        const sibling = await newContainer("Also has bytes");
        const mine = await storeBlob(containerId, "in scope");
        const theirs = await storeBlob(sibling, "out of scope");

        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        const permitted = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${mine}?containerId=${containerId}`,
            headers: auth(token)
        });
        expect(permitted.statusCode).toBe(200);

        // The other container's blob, asked for honestly: refused by the scope, before any ACL check.
        const other = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${theirs}?containerId=${sibling}`,
            headers: auth(token)
        });
        expect(other.statusCode).toBe(403);

        // And the same blob asked for dishonestly, naming the scoped container it does not belong to:
        // past the scope, and stopped by the missing reference rather than disclosed.
        const laundered = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${theirs}?containerId=${containerId}`,
            headers: auth(token)
        });
        expect(laundered.statusCode).toBe(404);
    });

    /**
     * The half of the scope that used to be missing, and the reason it is now an allowlist.
     *
     * The old rule was "every uuid in the path must be the scoped container". Nothing in it applied to
     * a route that carries its ids in the *query string*, or to one that carries no id at all — so a
     * render token could ask `/api/containers/contents?ids=…` for the markdown of anything its user
     * could read, and `/api/search` for all of it. The credential sits in the query string of a page
     * whose whole job is to run plugin code, so "any plugin loaded during an export" is who could do
     * that.
     */
    it("cannot read another container through a route that names ids in the query", async () => {
        const containerId = await newContainer("Scoped");
        const sibling = await newContainer("Somebody else's business");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        // The owner's own session reads both, which is what makes this a scope test and not an ACL one.
        const permitted = await app.server.inject({
            method: "GET",
            url: `/api/containers/contents?ids=${sibling}`,
            headers: auth(owner.token)
        });
        expect(permitted.statusCode).toBe(200);

        const scoped = await app.server.inject({
            method: "GET",
            url: `/api/containers/contents?ids=${sibling}`,
            headers: auth(token)
        });
        expect(scoped.statusCode).toBe(403);

        // Naming its *own* container is refused too, and deliberately: the route takes a list, so
        // permitting it would mean re-implementing the scope inside the handler.
        const evenItsOwn = await app.server.inject({
            method: "GET",
            url: `/api/containers/contents?ids=${containerId}`,
            headers: auth(token)
        });
        expect(evenItsOwn.statusCode).toBe(403);
    });

    it("cannot search, list roots, or reach anything else that names no container", async () => {
        const containerId = await newContainer("Scoped");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        for (const url of [
            "/api/search?q=anything",
            "/api/containers/roots",
            "/api/chats",
            "/api/notifications",
            "/api/view-groups",
            "/api/agent/models"
        ]) {
            const response = await app.server.inject({ method: "GET", url, headers: auth(token) });
            expect(response.statusCode, url).toBe(403);
        }
    });

    /**
     * The three id-less routes it *may* have, because the export page cannot draw anything without
     * them: who the session is, where the plugin's code lives, and what the type it is mounting is.
     * All three answer with instance metadata or the caller's own account — nothing about a container
     * and nothing about another person.
     */
    it("still reaches the metadata an export needs", async () => {
        const containerId = await newContainer("Scoped");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        for (const url of ["/api/auth/me", "/api/plugins/runtime", "/api/container-types"]) {
            const response = await app.server.inject({ method: "GET", url, headers: auth(token) });
            expect(response.statusCode, url).toBe(200);
        }
    });

    /** A route may name its own container in the path and somebody else's in the query. */
    it("cannot ask about another container through a query parameter", async () => {
        const containerId = await newContainer("Scoped");
        const sibling = await newContainer("The target");
        const job = (await requestExport(containerId, owner.token)).json();
        const { token } = await collect(job.id);

        const response = await app.server.inject({
            method: "GET",
            url: `/api/containers/${containerId}/can-embed?target=${sibling}`,
            headers: auth(token)
        });
        expect(response.statusCode).toBe(403);
    });
});

/**
 * **An export made without a browser** (ADR 0006): the stored blob, or the plugin's service — and the
 * render service only for the rest, or when the service does not answer.
 *
 * Both seams are stubbed on the running app. The type registry is told what two invented types
 * declare, so the suite does not depend on which plugins the development database has installed; the
 * plugin registry's `callBackend` stands in for the service, recording what it was asked.
 */
describe("an export made without a browser", () => {
    const fileType = "export-test-file";
    const eventType = "export-test-event";
    const declarations: Record<string, ContainerExportDeclaration[]> = {
        [fileType]: [{ from: "blob", configKey: "blobId" }],
        [eventType]: [{ from: "service", mimeType: "text/calendar" }]
    };
    const calls: PluginRpcEnvelope[] = [];
    let answer: (envelope: PluginRpcEnvelope) => Promise<unknown> = async () => undefined;

    beforeAll(() => {
        const types = app.server.containerTypes;
        const describeType = types.describeType.bind(types);
        types.describeType = async (type: string) =>
            declarations[type]
                ? {
                      ...(await describeType("directory")),
                      type,
                      pluginId: "dev.note.export-test",
                      exports: declarations[type]
                  }
                : describeType(type);
        app.server.pluginRegistry.callBackend = async (_pluginId: string, envelope: PluginRpcEnvelope) => {
            calls.push(envelope);
            return answer(envelope);
        };
    });

    async function insert(type: string, title: string, config: Record<string, unknown> = {}): Promise<string> {
        const id = uuidv7();
        sortKey += 1;
        await db.insert(containers).values({
            id,
            type,
            pluginId: "dev.note.export-test",
            parentId: rootId,
            rootId,
            sortKey: `a${sortKey}`,
            title,
            ownerId: owner.id,
            config
        });
        return id;
    }

    /** A blob this container holds as its content, verified, as an upload leaves it. */
    async function upload(containerId: string, contentType: string): Promise<string> {
        const blob = await app.server.blobService.store(
            new TextEncoder().encode(`bytes of ${containerId}`),
            contentType,
            {
                containerId,
                role: "content",
                uploadedBy: owner.id
            }
        );
        await db.update(blobReferences).set({ verified: true }).where(eq(blobReferences.blobId, blob.id));
        return blob.id;
    }

    it("hands back a file's own blob at once, and writes no second reference to it", async () => {
        const fileId = await insert(fileType, "screenshot.png");
        const blobId = await upload(fileId, "image/png");
        await db.update(containers).set({ config: { blobId } }).where(eq(containers.id, fileId));

        const job = (await requestExport(fileId, owner.token, "image/png")).json();
        expect(job.status).toBe("done");
        expect(job.blobId).toBe(blobId);
        const references = await db.select().from(blobReferences).where(eq(blobReferences.blobId, blobId));
        expect(references.map((reference) => reference.role)).toEqual(["content"]);

        // Any other format is a conversion, which only a render can make.
        const printed = (await requestExport(fileId, owner.token, "application/pdf")).json();
        expect(printed.status).toBe("queued");
        expect(printed.blobId).toBeNull();
    });

    it("does not hand out a blob the container only names", async () => {
        const other = await insert(fileType, "somebody else's.png");
        const theirs = await upload(other, "image/png");
        const fileId = await insert(fileType, "claims.png", { blobId: theirs });

        const job = (await requestExport(fileId, owner.token, "image/png")).json();
        expect(job.status).toBe("queued");
        expect(job.blobId).toBeNull();
    });

    it("has the plugin's service write the file, as the person who asked", async () => {
        calls.length = 0;
        const ics = "BEGIN:VCALENDAR\r\nMETHOD:PUBLISH\r\nEND:VCALENDAR\r\n";
        answer = async () => ({ data: Buffer.from(ics).toString("base64") });
        const eventId = await insert(eventType, "Standup");

        const created = (await requestExport(eventId, owner.token, "text/calendar")).json();
        await app.server.jobs.idle();

        const job = await app.server.exportService.get(owner.id, created.id);
        expect(job.status).toBe("done");
        const [blob] = await db.select().from(blobs).where(eq(blobs.id, job.blobId!));
        expect(blob?.contentType).toBe("text/calendar");
        expect(blob?.size).toBe(Buffer.byteLength(ics));

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
            containerId: eventId,
            containerType: eventType,
            userId: owner.id,
            action: "container.export",
            permission: "view",
            payload: { mimeType: "text/calendar", requestedBy: { email: owner.email } }
        });
    });

    it("hands the job to the render service when the service does not answer", async () => {
        answer = async () => {
            throw new Error("The dev.note.export-test service did not answer");
        };
        const eventId = await insert(eventType, "Retro");

        const created = (await requestExport(eventId, owner.token, "text/calendar")).json();
        await app.server.jobs.idle();

        const job = await app.server.exportService.get(owner.id, created.id);
        expect(job.status).toBe("queued");
        // Still collectable the render service's way — which is where the page's `toExportBytes` runs.
        const details = await collect(created.id);
        expect(details.mimeType).toBe("text/calendar");
    });

    it("renders what no declaration covers, as before", async () => {
        calls.length = 0;
        const eventId = await insert(eventType, "Planning");
        const job = (await requestExport(eventId, owner.token, "application/pdf")).json();
        await app.server.jobs.idle();
        expect(job.status).toBe("queued");
        expect(calls).toHaveLength(0);
    });
});
